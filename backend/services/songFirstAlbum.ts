import { db } from "../config/db-sqlite.ts";
import { asAppError } from "../../lib/errors.ts";
import { logger } from "./logger.ts";
import { libraryManager } from "./libraryManager.ts";
import { getAlbumByMbid as getMetadataAlbumByMbid } from "./providers/metadataProvider.ts";
import { downloadTracker, type DownloadTrackInput } from "./downloadJobs/downloadTracker.ts";

// LOCAL PATCH (song first): a song a person asks for downloads alone, so it
// lands as fast as a single search can find it. The rest of its album is
// requested afterwards as ordinary background work (cause "missing", so it
// never queues ahead of another person's request).
// Created here, not in migrations: migrations are numbered by position, so a
// fork-only migration would shift upstream's next one. IF NOT EXISTS is safe
// to run on every start.
db.exec(`
  CREATE TABLE IF NOT EXISTS song_album_followups (
    job_id TEXT PRIMARY KEY NOT NULL,
    album_mbid TEXT NOT NULL,
    album_name TEXT NOT NULL,
    artist_mbid TEXT NOT NULL,
    artist_name TEXT NOT NULL,
    release_mbid TEXT,
    created_at INTEGER NOT NULL
  );
`);

export const FOLLOW_UP_KEEP_MS = 24 * 60 * 60 * 1000;
// The song database (MusicBrainz) is down now and then: ask again later instead of dropping the album.
export const FOLLOW_UP_RETRY_MS = [2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000];

// Only a studio album, EP or single is brought whole: a song credited to a
// remix EP, a live album or a greatest-hits set stays a single song.
const NOT_WHOLE_ALBUM_TYPES = new Set([
  "compilation",
  "remix",
  "live",
  "dj-mix",
  "mixtape/street",
  "demo",
  "interview",
  "spokenword",
  "audio drama",
]);

type FollowUpRow = {
  job_id: string;
  album_mbid: string;
  album_name: string;
  artist_mbid: string;
  artist_name: string;
  release_mbid: string | null;
  created_at: number;
};

const insertStmt = db.prepare(
  `INSERT OR REPLACE INTO song_album_followups
     (job_id, album_mbid, album_name, artist_mbid, artist_name, release_mbid, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
);
const selectStmt = db.prepare<[string], FollowUpRow>(
  "SELECT * FROM song_album_followups WHERE job_id = ?",
);
const selectAllStmt = db.prepare<[], FollowUpRow>("SELECT * FROM song_album_followups");
const deleteStmt = db.prepare("DELETE FROM song_album_followups WHERE job_id = ?");
const pruneStmt = db.prepare("DELETE FROM song_album_followups WHERE created_at < ?");

export async function albumFollowUpWanted(track: DownloadTrackInput) {
  const albumMbid = String(track.albumMbid || "").trim();
  const albumName = String(track.albumName || "").trim();
  const artistMbid = String(track.artistMbid || "").trim();
  const artistName = String(track.artistName || "").trim();
  if (!albumMbid || !albumName || !artistMbid || !artistName) return false;
  try {
    return await isWholeAlbum(albumMbid);
  } catch {
    // The song database did not answer (MusicBrainz often says 503): remember the album anyway and
    // look again when it is requested. Answering no here lost the album for good.
    return true;
  }
}

async function isWholeAlbum(albumMbid: string) {
  const group = await getMetadataAlbumByMbid(albumMbid);
  const types = (group?.secondaryTypes || []).map((type: string) => type.toLowerCase());
  return Boolean(group) && !types.some((type: string) => NOT_WHOLE_ALBUM_TYPES.has(type));
}

// Remembers that the song of this job brings its album once it is in.
export async function rememberAlbumFollowUp(
  jobId: string | null | undefined,
  track: DownloadTrackInput,
) {
  if (!jobId) return false;
  try {
    if (!(await albumFollowUpWanted(track))) return false;
    const now = Date.now();
    pruneStmt.run(now - FOLLOW_UP_KEEP_MS);
    insertStmt.run(
      jobId,
      String(track.albumMbid).trim(),
      String(track.albumName).trim(),
      String(track.artistMbid).trim(),
      String(track.artistName).trim(),
      track.releaseMbid ? String(track.releaseMbid) : null,
      now,
    );
    return true;
  } catch (error) {
    logger.warn("library", "Could not remember the album follow-up of a song request", {
      error: asAppError(error)?.message,
    });
    return false;
  }
}

// For a song a person asked for: its album follows once the song is in. A song
// that is in already (copied from a playlist, or finished meanwhile) has no
// completion left to wait for, so its album is requested at once.
export async function followSongWithAlbum(
  jobId: string | null | undefined,
  track: DownloadTrackInput,
) {
  if (!(await rememberAlbumFollowUp(jobId, track))) return;
  if (downloadTracker.getJob(jobId)?.status === "done") void queueAlbumAfterSong(jobId);
}

// Called when a song's job is in the library: requests the rest of its album
// as low-priority background work, once.
export async function queueAlbumAfterSong(jobId: string | null | undefined) {
  if (!jobId) return null;
  return claimFollowUp(jobId, 0);
}

// After a restart: albums whose song came in but which were still waiting to be asked for again.
export async function resumeAlbumFollowUps() {
  pruneStmt.run(Date.now() - FOLLOW_UP_KEEP_MS);
  for (const { job_id: jobId } of selectAllStmt.all()) {
    if (downloadTracker.getJob(jobId)?.status === "done") await claimFollowUp(jobId, 0);
  }
}

// Whoever deletes the row does the work: the song may finish in another process than the one that remembered it.
async function claimFollowUp(jobId: string, attempt: number) {
  const row = selectStmt.get(jobId);
  if (!row || deleteStmt.run(jobId).changes === 0) return null;
  return requestFollowUpAlbum(row, attempt);
}

async function requestFollowUpAlbum(row: FollowUpRow, attempt: number) {
  try {
    // Looked at again here: it may have been remembered while the song database did not answer.
    if (!(await isWholeAlbum(row.album_mbid))) return null;
    return await libraryManager.requestAlbumFromSearch({
      albumMbid: row.album_mbid,
      albumName: row.album_name,
      artistMbid: row.artist_mbid,
      artistName: row.artist_name,
      releaseMbid: row.release_mbid,
      cause: { kind: "missing", playlistId: null },
      followsSongRequest: true,
    });
  } catch (error) {
    const statusCode = asAppError(error)?.statusCode ?? 500;
    const retryMs = statusCode >= 500 ? FOLLOW_UP_RETRY_MS[attempt] : undefined;
    if (retryMs !== undefined) {
      // Written back while it waits, so a restart does not lose the album.
      insertStmt.run(
        row.job_id,
        row.album_mbid,
        row.album_name,
        row.artist_mbid,
        row.artist_name,
        row.release_mbid,
        row.created_at,
      );
      setTimeout(() => void claimFollowUp(row.job_id, attempt + 1), retryMs).unref();
    }
    logger.warn("library", "Album follow-up of a song request failed", {
      jobId: row.job_id,
      error: asAppError(error)?.message,
      retryInMs: retryMs ?? null,
    });
    return null;
  }
}
