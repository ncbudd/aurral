import { db } from "../config/db-sqlite.ts";
import { recordTrackJobQueued } from "./aurralHistoryService.ts";
import { clearTrackMonitoringExclusion } from "./monitoringStore.ts";
import {
  clearTrackAttempts,
  downloadTracker,
  findActiveSameSongJob,
  type DownloadTrackInput,
} from "./downloadJobs/downloadTracker.ts";
import { asAppError } from "../../lib/errors.ts";
import { getLibraryTrackOwnership } from "./libraryQueryService.ts";
import { logger } from "./logger.ts";
import { keepInLibrary } from "./playlists/playlistLibrary.ts";
import { downloadWorker } from "./downloadJobs/downloadWorker.ts";
import { reuseTrackForPlaylist } from "./downloadJobs/fileReuse.ts";
import { libraryManager } from "./libraryManager.ts";
import { isSameSongTitle } from "./trackMatching/titleText.ts";
import { artistNameKey } from "./apiClients/deezer.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { rememberAlbumFollowUp } from "./songFirstAlbum.ts";

type SongRequester = Pick<RequestUser, "id" | "username" | "role" | "permissions"> | null;

// LOCAL PATCH (same-song requests): the Library has the song when a file of
// the artist carries the same title with or without a decoration such as
// "(Spider-Man: Into the Spider-Verse)".
const ownedTitlesStmt = db.prepare<[string], { title: string; artistName: string | null }>(`
  SELECT track.title AS title, COALESCE(track.artist_name, artist.name) AS artistName
  FROM library_tracks AS track
  JOIN library_media_files AS media ON media.track_id = track.id AND media.available = 1
  LEFT JOIN library_albums AS album ON album.id = media.album_id
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE lower(track.title) LIKE ?
  LIMIT 200
`);

export function ownsSameSong({
  artistName,
  trackName,
}: Pick<DownloadTrackInput, "artistName" | "trackName">) {
  const title = String(trackName || "").trim();
  const artist = artistNameKey(artistName);
  if (!title || !artist) return false;
  const prefix = `${title.toLowerCase().slice(0, 3).replace(/[%_]/g, "")}%`;
  return ownedTitlesStmt
    .all(prefix)
    .some((row) => artistNameKey(row.artistName) === artist && isSameSongTitle(row.title, title));
}

const libraryTrackStmt = db.prepare("SELECT 1 FROM library_tracks WHERE mbid = ? LIMIT 1");

export function findQueuedLibraryTrackJob({
  artistName,
  trackName,
  trackMbid = null,
  durationMs = null,
}: Pick<DownloadTrackInput, "artistName" | "trackName" | "trackMbid"> & {
  durationMs?: unknown;
}) {
  // LOCAL PATCH (requests stall): the artist's working library jobs and the
  // song's first open job, read narrowly instead of every job ever queued
  // (hundreds of thousands after a big grab) twice per song request.
  const sameSong = findActiveSameSongJob(downloadTracker.getActiveLibraryJobsByArtist(artistName), {
    artistName,
    trackName,
    trackMbid,
    durationMs,
  });
  if (sameSong) return sameSong;
  return downloadTracker.findOpenLibraryTrackJob({ trackMbid, artistName, trackName });
}

// LOCAL PATCH (song first): a song someone asks for downloads alone and
// first. Once it is in, the rest of its album follows as background work
// (see songFirstAlbum.ts), so the person is not kept waiting for a whole album.

// Asking for a track is the user's way to want it again, so it also clears an
// exclusion left by deleting it. An automatic request from artist monitoring
// leaves exclusions and tracks the Library already lists alone.
export async function requestLibraryTrack(
  track: DownloadTrackInput,
  {
    libraryTrackId = null,
    user = null,
    automatic = false,
  }: {
    libraryTrackId?: unknown;
    user?: SongRequester;
    automatic?: boolean;
  } = {},
) {
  if (!automatic) {
    // a person asking again starts the song's attempt count over
    clearTrackAttempts({ artistName: track.artistName, trackName: track.trackName });
    keepInLibrary(track);
    clearTrackMonitoringExclusion({
      mbid: track.trackMbid,
      artistMbid: track.artistMbid,
      artistName: track.artistName,
      title: track.trackName,
    });
  }
  const alreadyOwned = getLibraryTrackOwnership({
    trackMbid: track.trackMbid,
    artistName: track.artistName,
    trackName: track.trackName,
  });
  if (alreadyOwned || ownsSameSong(track)) return { alreadyOwned: true, queued: false };

  if (automatic && track.trackMbid && libraryTrackStmt.get(track.trackMbid)) {
    return { queued: false, skipped: true };
  }
  const monitoredTrack = automatic
    ? null
    : await libraryManager.monitorTrack({
        libraryTrackId,
        trackMbid: track.trackMbid,
        albumMbid: track.albumMbid,
      });
  if (monitoredTrack) {
    for (const jobId of monitoredTrack.queuedJobIds) {
      recordTrackJobQueued(downloadTracker.getJob(jobId), user);
    }
    if (!automatic) await rememberAlbumFollowUp(monitoredTrack.queuedJobIds[0], track);
    return {
      queued: monitoredTrack.queuedJobIds.length > 0,
      jobId: monitoredTrack.queuedJobIds[0] || null,
      monitored: true,
    };
  }

  const cause = { kind: automatic ? "monitoring" : "request", playlistId: null } as const;
  const existingJob = findQueuedLibraryTrackJob(track);
  if (existingJob?.status === "saved") {
    downloadTracker.setPending(existingJob.id, null, { cause });
    recordTrackJobQueued(downloadTracker.getJob(existingJob.id), user);
    if (!automatic) await rememberAlbumFollowUp(existingJob.id, track);
    return { queued: true, jobId: existingJob.id };
  }
  if (existingJob) {
    if (!automatic) recordTrackJobQueued(existingJob);
    return { queued: true, jobId: existingJob.id, alreadyQueued: true };
  }

  const jobId = downloadTracker.addJob(track, "library", { saved: true, cause });
  if (!jobId) return { error: "Track details are incomplete", statusCode: 400 };

  try {
    const reuse = await reuseTrackForPlaylist(track, "library", {
      downloadRoot: downloadWorker.downloadRoot,
      existingJobId: jobId,
      targetPlaylistType: "library",
      skipHistory: true,
    });
    if (reuse.reused) return { queued: false, reused: true, jobId };
  } catch (error) {
    logger.warn("library", "Track reuse failed; leaving acquisition queued", {
      error: asAppError(error)?.message,
    });
  }

  downloadTracker.setPending(jobId);
  recordTrackJobQueued(downloadTracker.getJob(jobId), user);
  if (!automatic) await rememberAlbumFollowUp(jobId, track);
  return { queued: true, jobId };
}
