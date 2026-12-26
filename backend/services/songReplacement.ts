import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { db } from "../config/db-sqlite.ts";
import { searchDeezerTracks } from "./apiClients/deezer.ts";
import { downloadTracker, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { pickDeezerTrackLength } from "./downloadJobs/trackSearchContext.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { getQualityProfile } from "./qualityProfile.ts";
import { classifyAdvertisedQuality } from "./qualityProfileModel.ts";
import { isSameRecording, isSameSound, readSoundPrint, type SoundPrint } from "./soundPrint.ts";

// LOCAL PATCH (another copy): a person says what is wrong with a song they
// have, and Aurral looks for another file that does not have the same fault.
// The search itself is Aurral's own replacement search. This adds the reason:
// which files it passes over, and a check that the new file is not the old
// recording again. The old file stays until a new one is in its place.
// Created here, not in migrations: migrations are numbered by position, so a
// fork-only migration would shift upstream's next one.
db.exec(`
  CREATE TABLE IF NOT EXISTS song_replacements (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    song_id TEXT NOT NULL,
    song_key TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    source_job_id TEXT NOT NULL,
    job_id TEXT,
    message TEXT,
    old_size INTEGER,
    old_tier TEXT,
    old_sound BLOB,
    new_path TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_song_replacements_job ON song_replacements(job_id);
  CREATE INDEX IF NOT EXISTS idx_song_replacements_song ON song_replacements(song_key);
`);

export const REPLACEMENT_REASONS = ["censored", "version", "quality", "other"] as const;
export type ReplacementReason = (typeof REPLACEMENT_REASONS)[number];
export type ReplacementStatus = "searching" | "downloading" | "replaced" | "failed";

export const MAX_OPEN_REPLACEMENTS = 10;
const KEEP_MS = 180 * 24 * 60 * 60 * 1000;
// A search that has no job yet is still on its way to the queue for this long.
const START_GRACE_MS = 60 * 60 * 1000;
// The same recording differs by a few seconds between releases.
const SAME_LENGTH_MS = 5000;

type ReplacementRow = {
  id: string;
  user_id: string;
  song_id: string;
  song_key: string;
  reason: ReplacementReason;
  status: "open" | "replaced" | "failed";
  source_job_id: string;
  job_id: string | null;
  message: string | null;
  old_size: number | null;
  old_tier: string | null;
  old_sound: Buffer | null;
  new_path: string | null;
  created_at: number;
  finished_at: number | null;
};

const insertStmt = db.prepare(
  `INSERT INTO song_replacements
     (id, user_id, song_id, song_key, reason, status, source_job_id, created_at)
   VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
);
const byIdStmt = db.prepare<[string], ReplacementRow>(
  "SELECT * FROM song_replacements WHERE id = ?",
);
const openByJobStmt = db.prepare<[string], ReplacementRow>(
  "SELECT * FROM song_replacements WHERE job_id = ? AND status = 'open'",
);
const isOpenJobStmt = db.prepare<[string], { id: string }>(
  "SELECT id FROM song_replacements WHERE job_id = ? AND status = 'open'",
);
const openBySourceStmt = db.prepare<[string], ReplacementRow>(
  "SELECT * FROM song_replacements WHERE source_job_id = ? AND status = 'open' ORDER BY created_at DESC",
);
const openByUserStmt = db.prepare<[string], ReplacementRow>(
  "SELECT * FROM song_replacements WHERE user_id = ? AND status = 'open'",
);
const linkStmt = db.prepare(
  "UPDATE song_replacements SET job_id = ?, old_size = ?, old_tier = ? WHERE id = ?",
);
const saveSoundStmt = db.prepare("UPDATE song_replacements SET old_sound = ? WHERE id = ?");
const refusedSoundsStmt = db.prepare<[string], { old_sound: Buffer }>(
  `SELECT old_sound FROM song_replacements
   WHERE song_key = ? AND status = 'replaced' AND old_sound IS NOT NULL`,
);
// Only a recording a person turned down is worth remembering: its sound keeps it from coming back.
const finishStmt = db.prepare(
  `UPDATE song_replacements
   SET status = @status, message = @message, new_path = @newPath, finished_at = @now,
       old_sound = CASE WHEN @status = 'replaced' AND reason IN ('censored', 'version')
                        THEN old_sound END
   WHERE id = @id AND status = 'open'`,
);
const pruneStmt = db.prepare(
  "DELETE FROM song_replacements WHERE status <> 'open' AND created_at < ?",
);

const songKey = (job: Pick<DownloadJob, "artistName" | "trackName">) =>
  `${job.artistName}\0${job.trackName}`.trim().toLowerCase();

export function isReplacementReason(value: unknown): value is ReplacementReason {
  return REPLACEMENT_REASONS.some((reason) => reason === value);
}

function finish(
  id: string,
  status: "replaced" | "failed",
  { message = null, newPath = null }: { message?: string | null; newPath?: string | null } = {},
) {
  finishStmt.run({ id, status, message, newPath, now: Date.now() });
}

export function failReplacement(id: string, message: string) {
  finish(id, "failed", { message });
}

// A search whose job is gone was cancelled or cleared from the queue.
function settle(row: ReplacementRow | undefined, now = Date.now()) {
  if (row?.status !== "open") return row;
  const alive = row.job_id
    ? downloadTracker.getJob(row.job_id) !== null
    : now - row.created_at < START_GRACE_MS;
  if (alive) return row;
  failReplacement(row.id, "The search was stopped");
  return byIdStmt.get(row.id);
}

// Whether a person waits for this job because they asked for another copy.
export const isReplacementRequest = (jobId: string | null | undefined) =>
  Boolean(jobId && isOpenJobStmt.get(jobId));

export function openReplacementOf(sourceJobId: string) {
  const row = settle(openBySourceStmt.get(sourceJobId));
  return row?.status === "open" ? row.id : null;
}

export function countOpenReplacements(userId: string) {
  return openByUserStmt.all(userId).filter((row) => settle(row)?.status === "open").length;
}

export function createReplacement({
  userId,
  songId,
  reason,
  sourceJob,
}: {
  userId: string;
  songId: string;
  reason: ReplacementReason;
  sourceJob: Pick<DownloadJob, "id" | "artistName" | "trackName">;
}) {
  pruneStmt.run(Date.now() - KEEP_MS);
  const id = randomUUID();
  insertStmt.run(id, userId, songId, songKey(sourceJob), reason, sourceJob.id, Date.now());
  return id;
}

function shownStatus({ status, job_id: jobId }: ReplacementRow): ReplacementStatus {
  if (status !== "open") return status;
  return jobId && downloadTracker.getJob(jobId)?.remoteUsername ? "downloading" : "searching";
}

export function readReplacement(id: string, userId: string) {
  const row = settle(byIdStmt.get(id));
  if (row?.user_id !== userId) return null;
  return {
    id: row.id,
    status: shownStatus(row),
    songId: row.song_id,
    message: row.message,
    newPath: row.new_path,
  };
}

// Which file a job holds now, as the search names it, so no one is asked for it again.
function rejectCurrentFile(sourceJob: DownloadJob, replacementJobId: string) {
  const key =
    sourceJob.remoteUsername && sourceJob.remoteFilename
      ? { source: "slskd", key: `${sourceJob.remoteUsername}\0${sourceJob.remoteFilename}` }
      : { source: sourceJob.downloadSource, key: sourceJob.releaseGuid };
  if (!key.source || !key.key) return;
  for (const id of [sourceJob.id, replacementJobId]) {
    downloadTracker.recordDeniedSource(id, key.source, key.key, { explicit: true });
  }
}

// The song's usual length, when the file is clearly another one. The wrong
// version often came from a wrong release, so neither that release nor its
// recording says what to look for.
async function forgetWrongVersion(sourceJob: DownloadJob, replacementJobId: string) {
  const oldLength = Number(sourceJob.durationMs) || 0;
  const usual = await searchDeezerTracks(`${sourceJob.artistName} ${sourceJob.trackName}`)
    .then((found) => pickDeezerTrackLength(found, sourceJob))
    .catch(() => null);
  const differs = usual !== null && Math.abs(usual - oldLength) > SAME_LENGTH_MS;
  downloadTracker.updateMetadata(replacementJobId, {
    trackMbid: null,
    releaseMbid: null,
    durationMs: differs ? usual : null,
  });
}

export const isReplacementOpen = (id: string) => byIdStmt.get(id)?.status === "open";

export async function beginReplacement(
  id: string,
  sourceJob: DownloadJob,
  replacementJobId: string,
) {
  const row = byIdStmt.get(id);
  if (row?.status !== "open") return;
  const size = sourceJob.finalPath
    ? (await stat(sourceJob.finalPath).catch(() => null))?.size
    : undefined;
  linkStmt.run(replacementJobId, size ?? null, sourceJob.qualityTier ?? null, id);
  if (row.reason === "version") await forgetWrongVersion(sourceJob, replacementJobId);
  rejectCurrentFile(sourceJob, replacementJobId);
}

// "Clean Bandit" and a song called "Edited" are not clean versions, so the
// word counts only as a label: in brackets, or before "version" and the like.
const CENSORED_LABEL =
  /[([{][^)\]}]*\b(?:clean|censored|edited|radio\s+(?:edit|version))\b[^)\]}]*[)\]}]|\b(?:clean|censored|edited|radio)[\s_.-]+(?:version|edit|album)\b|\bcensored\b/i;
const EXPLICIT_LABEL =
  /[([{][^)\]}]*\b(?:explicit|uncensored|dirty)\b[^)\]}]*[)\]}]|\buncensored\b/i;

export const isCensoredLabel = (text: string) => CENSORED_LABEL.test(text);
export const isExplicitLabel = (text: string) => EXPLICIT_LABEL.test(text);

type Listing = NonNullable<Parameters<typeof classifyAdvertisedQuality>[2]> & {
  file?: unknown;
  size?: unknown;
  bitrate?: unknown;
};

const tierRank = (tier: string | null | undefined) => {
  const rank = tier ? getQualityProfile().order.findIndex((entry) => entry === tier) : -1;
  return rank < 0 ? null : rank;
};

function isWorseTier(tier: string | null | undefined, than: string | null | undefined) {
  const rank = tierRank(tier);
  const current = tierRank(than);
  return rank !== null && current !== null && rank > current;
}

// What the reason says about the files a search lists, or null for a job nobody gave a reason for.
export function replacementListingRules(job: Pick<DownloadJob, "id" | "trackName" | "albumName">) {
  const row = openByJobStmt.get(job.id);
  if (!row) return null;
  const wanted = `${job.trackName} ${job.albumName ?? ""}`;
  const censored = row.reason === "censored" && !isCensoredLabel(wanted);
  return {
    refuses: (listing: Listing) => {
      const file = String(listing.file ?? "");
      if (row.old_size && Number(listing.size) === row.old_size) return true;
      if (censored && isCensoredLabel(file)) return true;
      return (
        row.reason === "quality" &&
        isWorseTier(classifyAdvertisedQuality(file, listing.bitrate, listing), row.old_tier)
      );
    },
    prefers: (listing: Listing) => censored && isExplicitLabel(String(listing.file ?? "")),
  };
}

async function oldSound(row: ReplacementRow, oldPath: string): Promise<SoundPrint | null> {
  if (row.old_sound) return new Uint8Array(row.old_sound);
  const print = await readSoundPrint(oldPath);
  if (print) saveSoundStmt.run(Buffer.from(print), row.id);
  return print;
}

const SAME_AGAIN = "another copy: this is the same recording again";

const turnedDownSounds = (key: string) =>
  refusedSoundsStmt.all(key).map((entry) => new Uint8Array(entry.old_sound));

// An automatic upgrade must not bring back the recording a person had replaced.
async function upgradeObjection(jobId: string, filePath: string) {
  const job = downloadTracker.getJob(jobId);
  if (!job?.upgradeForJobId) return null;
  const turnedDown = turnedDownSounds(songKey(job));
  if (!turnedDown.length) return null;
  const sound = await readSoundPrint(filePath);
  return sound && turnedDown.some((print) => isSameRecording(print, sound)) ? SAME_AGAIN : null;
}

function soundObjection(
  row: ReplacementRow,
  before: SoundPrint,
  after: SoundPrint,
  tier: string | null | undefined,
) {
  if (row.reason === "censored" || row.reason === "version") {
    return [before, ...turnedDownSounds(row.song_key)].some((print) =>
      isSameRecording(print, after),
    )
      ? SAME_AGAIN
      : null;
  }
  // A better file of the same master can sound the same, and that is what was asked for.
  const sameQuality = tierRank(tier) === tierRank(row.old_tier);
  return sameQuality && isSameSound(before, after)
    ? "another copy: this file holds the very same sound"
    : null;
}

// Why a downloaded file may not take the old one's place, or null when it may.
// A file whose sound cannot be read is no reason to refuse the new one.
export async function replacementObjection(
  jobId: string,
  filePath: string,
  tier: string | null | undefined,
) {
  const row = openByJobStmt.get(jobId);
  if (!row) return upgradeObjection(jobId, filePath);
  if (row.reason === "quality" && isWorseTier(tier, row.old_tier)) {
    return `another copy: ${tier} is not better than ${row.old_tier}`;
  }
  const oldPath = downloadTracker.getJob(row.source_job_id)?.finalPath;
  if (!oldPath) return null;
  try {
    const [before, after] = [await oldSound(row, oldPath), await readSoundPrint(filePath)];
    if (!before || !after) return null;
    return soundObjection(row, before, after, tier);
  } catch (error) {
    logger.warn("replacement", "Could not compare a new copy with the old one", {
      jobId,
      reason: safeLogDiagnostic(error),
    });
    return null;
  }
}

type Checked = {
  valid: boolean;
  blocked: boolean;
  reason?: string | null;
  quality?: { tier: string | null } | null;
};

// A file the usual checks accept, or would hold for review, is then compared with the old one.
export async function withReplacementCheck<Validation extends Checked>(
  validation: Validation,
  jobId: string,
  filePath: string,
): Promise<Validation> {
  if (!validation.valid && !validation.blocked) return validation;
  const objection = await replacementObjection(jobId, filePath, validation.quality?.tier);
  return objection
    ? { ...validation, valid: false, blocked: false, reason: objection }
    : validation;
}

export function finishReplacementJob(
  jobId: string,
  result: { newPath: string } | { failed: string | null | undefined },
) {
  const row = openByJobStmt.get(jobId);
  if (!row) return;
  if ("newPath" in result) finish(row.id, "replaced", { newPath: result.newPath });
  else failReplacement(row.id, result.failed || "No other copy was found");
}
