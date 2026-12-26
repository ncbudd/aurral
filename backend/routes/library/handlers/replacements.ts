import { Hono } from "hono";
import * as v from "valibot";
import { asAppError } from "../../../../lib/errors.ts";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth, requirePermission } from "../../../middleware/guards.ts";
import type { AppEnv, RequestUser } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { readMissingAlbumTracks } from "../../../services/albumMissingTracks.ts";
import {
  downloadTracker,
  linksLibraryFileIntoFlow,
} from "../../../services/downloadJobs/downloadTracker.ts";
import {
  getDownloadSourceNotConfiguredMessage,
  isAnyDownloadSourceConfigured,
} from "../../../services/downloadSourceService.ts";
import { getLibraryMediaFile } from "../../../services/libraryMediaStore.ts";
import { resolveAurralOwnedTrackJob } from "../../../services/libraryTrackResearchService.ts";
import { logger } from "../../../services/logger.ts";
import { playlistOperationQueue } from "../../../services/playlists/playlistOperationQueue.ts";
import { isAurralOwnedPath } from "../../../services/qualityProfile.ts";
import {
  MAX_OPEN_REPLACEMENTS,
  REPLACEMENT_REASONS,
  countOpenReplacements,
  createReplacement,
  failReplacement,
  openReplacementOf,
  readReplacement,
} from "../../../services/songReplacement.ts";
import { resolveSong, songIdOfTrack } from "../../../services/subsonicLibraryService.ts";

// LOCAL PATCH (another copy): calls for client apps, with the song and album
// ids its Subsonic side knows.

const replaceInput = v.object({
  songId: v.pipe(v.string(), v.minLength(1), v.maxLength(1000)),
  reason: v.picklist(REPLACEMENT_REASONS),
});
const missingQuery = v.object({
  albumId: v.pipe(v.string(), v.minLength(1), v.maxLength(1000)),
});

const ownerOf = (user: RequestUser) => String(user.id);

// The download behind a song: the library's file, or a playlist's own one.
function sourceJobOf(songId: string, user: RequestUser) {
  const resolved = resolveSong(songId, user);
  if (!resolved) return null;
  if ("trackId" in resolved.entry) {
    return resolveAurralOwnedTrackJob({ trackId: resolved.entry.trackId });
  }
  const job = downloadTracker.getJob(resolved.entry.jobId);
  return job?.status === "done" &&
    isAurralOwnedPath(job.finalPath) &&
    !linksLibraryFileIntoFlow(job)
    ? job
    : null;
}

function currentSongId(newPath: string | null) {
  if (!newPath) return null;
  const file = getLibraryMediaFile({ source: "aurral", path: newPath });
  return file ? songIdOfTrack(file.track_id) : null;
}

export default new Hono<AppEnv>()
  .basePath("/library")
  .post(
    "/songs/replace",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", replaceInput),
    async (c) => {
      const { songId, reason } = c.req.valid("json");
      const userId = ownerOf(c.var.user);
      const sourceJob = sourceJobOf(songId, c.var.user);
      if (!sourceJob) {
        return c.json(
          { error: "This file was not downloaded by Aurral", code: "not_replaceable" },
          404,
        );
      }
      if (!isAnyDownloadSourceConfigured()) {
        return c.json({ error: getDownloadSourceNotConfiguredMessage(), code: "no_source" }, 400);
      }
      const running = openReplacementOf(sourceJob.id);
      if (running || downloadTracker.findActiveUpgradeJob(sourceJob)) {
        return c.json(
          {
            error: "A search for this song is already running",
            code: "already_searching",
            id: running,
          },
          409,
        );
      }
      if (countOpenReplacements(userId) >= MAX_OPEN_REPLACEMENTS) {
        return c.json(
          { error: "Too many searches are running. Try again later.", code: "too_many" },
          429,
        );
      }
      const id = createReplacement({ userId, songId, reason, sourceJob });
      try {
        await playlistOperationQueue.enqueuePayload({
          kind: "song-replacement",
          label: `song-replacement:${id}`,
          replacementId: id,
          jobId: sourceJob.id,
        });
        return c.json({ id, status: "searching" as const }, 202);
      } catch (error) {
        failReplacement(id, "The search could not be started");
        logger.error("replacement", "Could not queue a song replacement", {
          reason: asAppError(error)?.message,
        });
        return c.json({ error: "Failed to start the search", code: "failed" }, 500);
      }
    },
  )
  .get("/songs/replace/:id", requireAuth, noCache, (c) => {
    const found = readReplacement(c.req.param("id"), ownerOf(c.var.user));
    if (!found) return c.json({ error: "Search not found" }, 404);
    const { newPath, ...replacement } = found;
    return c.json({ ...replacement, newSongId: currentSongId(newPath) }, 200);
  })
  .get("/albums/missing", requireAuth, noCache, validate("query", missingQuery), async (c) => {
    try {
      return c.json(await readMissingAlbumTracks(c.req.valid("query").albumId), 200);
    } catch (error) {
      logger.warn("library", "Could not read an album's missing songs", {
        reason: asAppError(error)?.message,
      });
      return c.json({ known: false }, 200);
    }
  });
