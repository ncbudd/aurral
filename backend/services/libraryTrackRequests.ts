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
import { getAlbumByMbid as getMetadataAlbumByMbid } from "./providers/metadataProvider.ts";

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

// LOCAL PATCH (whole album): a song someone asks for brings its whole album,
// so the Library grows by albums and people request less often. The album is
// requested like any album; the song is then the album's own job for it, so
// it downloads once, filed under the album.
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

async function queueWholeAlbum(track: DownloadTrackInput, user: SongRequester | undefined) {
  const albumMbid = String(track.albumMbid || "").trim();
  const albumName = String(track.albumName || "").trim();
  const artistMbid = String(track.artistMbid || "").trim();
  const artistName = String(track.artistName || "").trim();
  if (!albumMbid || !albumName || !artistMbid || !artistName) return null;
  // Only a studio album, EP or single is brought whole: a song credited to a
  // remix EP, a live album or a greatest-hits set downloads on its own.
  try {
    const group = await getMetadataAlbumByMbid(albumMbid);
    const types = (group?.secondaryTypes || []).map((type: string) => type.toLowerCase());
    if (!group || types.some((type: string) => NOT_WHOLE_ALBUM_TYPES.has(type))) return null;
  } catch {
    return null;
  }
  try {
    await libraryManager.requestAlbumFromSearch({
      albumMbid,
      albumName,
      artistMbid,
      artistName,
      releaseMbid: track.releaseMbid || null,
      user,
    });
  } catch (error) {
    logger.warn("library", "Whole-album request for a song failed; queueing the song alone", {
      error: asAppError(error)?.message,
    });
    return null;
  }
  // LOCAL PATCH (requests stall): the album's jobs, not every job.
  const albumJobs = downloadTracker
    .getByAlbumMbids([albumMbid])
    .filter(
      (job) =>
        job.playlistType === "library" &&
        String(job.albumMbid || "").toLowerCase() === albumMbid.toLowerCase(),
    );
  return findActiveSameSongJob(albumJobs, {
    artistName: track.artistName,
    trackName: track.trackName,
    // by title and length, not recording: the album's recording of the song
    // may differ from the one asked for (a single's), and is the one wanted
    durationMs: track.durationMs ?? null,
  });
}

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
  if (!automatic) {
    const albumJob = await queueWholeAlbum(track, user);
    if (albumJob) {
      if (albumJob.status === "saved") {
        downloadTracker.setPending(albumJob.id, null, {
          cause: { kind: "request", playlistId: null },
        });
      }
      // the asked-for song keeps its place ahead of other albums' backlog
      if (downloadTracker.getJob(albumJob.id)?.status === "pending") {
        downloadTracker.queueFirst([albumJob.id]);
      }
      return { queued: true, jobId: albumJob.id, alreadyQueued: true, wholeAlbum: true };
    }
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
  return { queued: true, jobId };
}
