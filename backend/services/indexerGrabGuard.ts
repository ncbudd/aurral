import { db } from "../config/db-sqlite.ts";

/**
 * Indexers ban accounts that download the same NZB over and over, so:
 * - concurrent jobs wanting the same NZB URL share the in-flight fetch, and a
 *   fetched NZB is reused for NZB_REUSE_MS, so a re-request, a retry or an
 *   upgrade of the same release soon after does not fetch it again;
 * - a release whose download failed, or finished without any audio, is not
 *   downloaded again for a week, by any job.
 */
export const GRAB_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;

const ensureTables = () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usenet_release_sends (
      identity TEXT PRIMARY KEY,
      pending_id TEXT,
      sent_at INTEGER NOT NULL,
      finished_at INTEGER,
      outcome TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_usenet_release_sends_pending
      ON usenet_release_sends(pending_id);
  `);
};

/** Which NZB this is, without the API key that fetched it. */
export function nzbCacheKey(downloadUrl: string, guid?: string | null) {
  const id = String(guid ?? "").trim();
  if (id) return `guid:${id}`;
  try {
    const url = new URL(downloadUrl);
    for (const name of [...url.searchParams.keys()]) {
      if (/^(apikey|api_key|r|i)$/iu.test(name)) url.searchParams.delete(name);
    }
    return `url:${url.toString()}`;
  } catch {
    return `url:${downloadUrl}`;
  }
}

export const NZB_REUSE_MS = 6 * 60 * 60 * 1000;
const NZB_REUSE_MAX = 200;

const inFlight = new Map<string, Promise<Buffer>>();
const fetched = new Map<string, { nzb: Buffer; at: number }>();

/**
 * One indexer fetch per NZB: concurrent callers share the running fetch, and
 * later callers get the same bytes until NZB_REUSE_MS has passed. A failed
 * fetch is not kept, so the next caller tries again.
 */
export async function fetchNzbOnce(key: string, fetch: () => Promise<Buffer>): Promise<Buffer> {
  const kept = fetched.get(key);
  if (kept && Date.now() - kept.at < NZB_REUSE_MS) return kept.nzb;
  if (kept) fetched.delete(key);
  const running = inFlight.get(key);
  if (running) return running;
  const work = fetch()
    .then((nzb) => {
      fetched.set(key, { nzb, at: Date.now() });
      while (fetched.size > NZB_REUSE_MAX) {
        const oldest = fetched.keys().next().value;
        if (oldest === undefined) break;
        fetched.delete(oldest);
      }
      return nzb;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
}

/** Whether this release failed or had no audio when downloaded this week. */
export function releaseKnownBad(identity: string): boolean {
  if (!identity) return false;
  ensureTables();
  const row = db
    .prepare("SELECT finished_at, outcome FROM usenet_release_sends WHERE identity = ?")
    .get(identity) as { finished_at: number | null; outcome: string | null } | undefined;
  return Boolean(
    row?.finished_at && Date.now() - row.finished_at < GRAB_MEMORY_MS && row.outcome === "bad",
  );
}

export function recordReleaseSent(identity: string, pendingId: string) {
  if (!identity) return;
  ensureTables();
  db.prepare(
    `INSERT INTO usenet_release_sends (identity, pending_id, sent_at, finished_at, outcome)
     VALUES (?, ?, ?, NULL, NULL)
     ON CONFLICT(identity) DO UPDATE SET pending_id = excluded.pending_id,
       sent_at = excluded.sent_at, finished_at = NULL, outcome = NULL`,
  ).run(identity, pendingId, Date.now());
}

export function recordReleaseBad(pendingId: string) {
  if (!pendingId) return;
  ensureTables();
  db.prepare(
    "UPDATE usenet_release_sends SET finished_at = ?, outcome = 'bad' WHERE pending_id = ?",
  ).run(Date.now(), pendingId);
}

/** For tests. */
export function forgetIndexerGrabs() {
  ensureTables();
  db.exec("DELETE FROM usenet_release_sends;");
  inFlight.clear();
  fetched.clear();
}
