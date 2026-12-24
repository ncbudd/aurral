import { db } from "../config/db-sqlite.ts";
import { dbOps } from "../db/helpers/index.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { jobActionsFor } from "./downloadJobs/jobAccess.ts";
import { recordTrackJobQueued, requesterFromMetadata, stableId } from "./aurralHistoryService.ts";
import { clearTrackMonitoringExclusion } from "./monitoringStore.ts";
import {
  clearTrackAttempts,
  downloadTracker,
  type DownloadJob,
  findActiveSameSongJob,
  isTrackAttemptCapped,
  type DownloadTrackInput,
  type JobCause,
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
import { followSongWithAlbum } from "./songFirstAlbum.ts";

type SongRequester = Pick<RequestUser, "id" | "username" | "role" | "permissions"> | null;

// LOCAL PATCH (same-song requests): the Library has the song when a file of
// the artist carries the same title with or without a decoration such as
// "(Spider-Man: Into the Spider-Verse)". A Flow's copy goes when the Flow rotates and
// a friend's copy is not ours, so neither counts.
const ownedTitlesStmt = db.prepare<[string], { title: string; artistName: string | null }>(`
  SELECT track.title AS title, COALESCE(track.artist_name, artist.name) AS artistName
  FROM library_tracks AS track
  JOIN library_media_files AS media ON media.track_id = track.id AND media.available = 1
    AND media.source IN ('aurral', 'readonly')
  LEFT JOIN library_albums AS album ON album.id = media.album_id
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  WHERE track.title LIKE ?
`);

export function ownsSameSong({
  artistName,
  trackName,
}: Pick<DownloadTrackInput, "artistName" | "trackName">) {
  const title = String(trackName || "").trim();
  const artist = artistNameKey(artistName);
  if (!title || !artist) return false;
  const prefix = `${title.toLowerCase().slice(0, 3).replace(/[%_]/g, "")}%`;
  // No row limit: "the..." alone matches thousands of songs, and past a limit an owned song
  // was missed and downloaded a second time.
  for (const row of ownedTitlesStmt.iterate(prefix)) {
    if (isSameSongTitle(row.title, title) && artistNameKey(row.artistName) === artist) return true;
  }
  return false;
}

export function libraryDownloadIssues(user: RequestUser) {
  const issues = downloadTracker.getLibraryIssues();
  const history =
    user.role === "admin"
      ? null
      : dbOps.getAurralHistoryByIds(issues.map((row) => stableId("track_download", row.id)));
  return issues.map((row) => {
    const { canControl, canReview } = jobActionsFor(
      user,
      { id: row.id, playlistType: "library", playlistId: "library" },
      () =>
        requesterFromMetadata(history?.get(stableId("track_download", row.id))?.metadata)?.userId,
    );
    return {
      mbid: row.track_mbid,
      artistName: row.artist_name,
      trackName: row.track_name,
      albumMbid: row.album_mbid,
      albumName: row.album_name,
      status: row.status,
      jobId: (row.status === "blocked" ? canReview : canControl) ? row.id : null,
    };
  });
}

const libraryTrackStmt = db.prepare("SELECT 1 FROM library_tracks WHERE mbid = ? LIMIT 1");

const sameText = (left: unknown, right: unknown) =>
  String(left || "").toLocaleLowerCase() === String(right || "").toLocaleLowerCase();

function jobMatchesAlbumScope(
  job: Pick<DownloadTrackInput, "albumMbid" | "albumName">,
  albumMbid: string | null | undefined,
  albumName: string | null | undefined,
) {
  const wantedMbid = String(albumMbid || "").trim();
  const wantedName = String(albumName || "").trim();
  if (wantedMbid) {
    if (job.albumMbid) return sameText(job.albumMbid, wantedMbid);
    return Boolean(wantedName) && Boolean(job.albumName) && sameText(job.albumName, wantedName);
  }
  if (wantedName) return Boolean(job.albumName) && sameText(job.albumName, wantedName);
  return true;
}

export function findQueuedLibraryTrackJob(
  {
    artistName,
    trackName,
    trackMbid = null,
    albumMbid = null,
    albumName = null,
    durationMs = null,
  }: Pick<
    DownloadTrackInput,
    "artistName" | "trackName" | "trackMbid" | "albumMbid" | "albumName" | "durationMs"
  >,
  { includeCancelled = true } = {},
) {
  const inScope = (job: DownloadJob | null) =>
    job && jobMatchesAlbumScope(job, albumMbid, albumName) ? job : null;
  // LOCAL PATCH (requests stall): the artist's working library jobs and the
  // song's first open job, read narrowly instead of every job ever queued
  // (hundreds of thousands after a big grab) twice per song request.
  const activeJobs = downloadTracker
    .getActiveLibraryJobsByArtist(artistName)
    .filter((job) => jobMatchesAlbumScope(job, albumMbid, albumName));
  return (
    findActiveSameSongJob(activeJobs, { artistName, trackName, trackMbid, durationMs }) ??
    inScope(
      downloadTracker.findOpenLibraryTrackJob(
        { trackMbid, artistName, trackName },
        { cancelled: includeCancelled },
      ),
    )
  );
}

// LOCAL PATCH (song first): a song someone asks for downloads alone and
// first. Once it is in, the rest of its album follows as background work
// (see songFirstAlbum.ts), so the person is not kept waiting for a whole album.

async function tryMonitorExistingTrack(
  track: DownloadTrackInput,
  libraryTrackId: unknown,
  user: SongRequester,
) {
  const monitoredTrack = await libraryManager.monitorTrack({
    libraryTrackId,
    trackMbid: track.trackMbid,
    albumMbid: track.albumMbid,
    albumName: track.albumName,
  });
  if (!monitoredTrack) return null;
  for (const jobId of monitoredTrack.queuedJobIds) {
    recordTrackJobQueued(downloadTracker.getJob(jobId), user);
  }
  await followSongWithAlbum(
    monitoredTrack.queuedJobIds[0] ?? findQueuedLibraryTrackJob(track)?.id,
    track,
  );
  return {
    queued: monitoredTrack.queuedJobIds.length > 0,
    jobId: monitoredTrack.queuedJobIds[0] || null,
    monitored: true as const,
  };
}

async function enqueueNewLibraryTrackJob(
  track: DownloadTrackInput,
  cause: JobCause,
  user: SongRequester,
) {
  const jobId = downloadTracker.addJob(track, "library", { saved: true, cause });
  if (!jobId) return { error: "Track details are incomplete", statusCode: 400 };

  try {
    const reuse = await reuseTrackForPlaylist(track, "library", {
      downloadRoot: downloadWorker.downloadRoot,
      existingJobId: jobId,
      targetPlaylistType: "library",
      skipHistory: true,
    });
    if (reuse.reused) {
      if (cause.kind === "request") await followSongWithAlbum(jobId, track);
      return { queued: false, reused: true as const, jobId };
    }
  } catch (error) {
    logger.warn("library", "Track reuse failed; leaving acquisition queued", {
      error: asAppError(error)?.message,
    });
  }

  downloadTracker.setPending(jobId);
  recordTrackJobQueued(downloadTracker.getJob(jobId), user);
  if (cause.kind === "request") await followSongWithAlbum(jobId, track);
  return { queued: true, jobId };
}

async function reuseOrRecordExistingTrackJob(
  track: DownloadTrackInput,
  cause: JobCause,
  automatic: boolean,
  user: SongRequester,
) {
  const existingJob = findQueuedLibraryTrackJob(
    automatic
      ? {
          artistName: track.artistName,
          trackName: track.trackName,
          trackMbid: track.trackMbid,
          durationMs: track.durationMs,
        }
      : track,
    { includeCancelled: automatic },
  );
  if (!existingJob) return null;
  if (existingJob.status === "saved") {
    downloadTracker.setPending(existingJob.id, null, { cause });
    recordTrackJobQueued(downloadTracker.getJob(existingJob.id), user);
    if (!automatic) await followSongWithAlbum(existingJob.id, track);
    return { queued: true, jobId: existingJob.id };
  }
  if (!automatic) {
    recordTrackJobQueued(existingJob);
    // a mix or playlist queued it first; the person who asks now still gets the album
    await followSongWithAlbum(existingJob.id, track);
  }
  return { queued: true, jobId: existingJob.id, alreadyQueued: true as const };
}

function isTrackAlreadyOwned(track: DownloadTrackInput, automatic: boolean) {
  return getLibraryTrackOwnership({
    trackMbid: track.trackMbid,
    artistName: track.artistName,
    trackName: track.trackName,
    ...(!automatic && {
      source: "local",
      albumMbid: track.albumMbid,
      releaseMbid: track.releaseMbid,
      albumName: track.albumName,
    }),
  });
}

// Asking for a track is the user's way to want it again, so it also clears an
// exclusion left by deleting it. An automatic request from artist monitoring
// leaves exclusions and tracks the Library already lists alone.
export async function requestLibraryTrack(
  track: DownloadTrackInput,
  options: {
    libraryTrackId?: unknown;
    user?: SongRequester;
    automatic?: boolean;
  } = {},
) {
  const automatic = options.automatic === true;
  const user = options.user ?? null;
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
  // A request for one track of a Library album fills that album, even when
  // another album already holds the song.
  const fillsAlbum = !automatic && options.libraryTrackId != null;
  if (isTrackAlreadyOwned(track, automatic) || (!fillsAlbum && ownsSameSong(track))) {
    return { alreadyOwned: true as const, queued: false };
  }

  if (automatic) {
    if (track.trackMbid && libraryTrackStmt.get(track.trackMbid)) {
      return { queued: false, skipped: true as const };
    }
    // Monitoring stops at the same limit as every other automatic download.
    if (isTrackAttemptCapped(track)) return { queued: false, skipped: true as const };
  } else {
    const monitored = await tryMonitorExistingTrack(track, options.libraryTrackId ?? null, user);
    if (monitored) return monitored;
  }

  const cause: JobCause = { kind: automatic ? "monitoring" : "request", playlistId: null };
  const existing = await reuseOrRecordExistingTrackJob(track, cause, automatic, user);
  return existing ?? enqueueNewLibraryTrackJob(track, cause, user);
}
