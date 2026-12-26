import { readFileSync } from "node:fs";
import { Hono, type Context } from "hono";
import * as v from "valibot";
import { libraryManager } from "../../../services/libraryManager.ts";
import { cacheFor, noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth, requirePermission, requireUserAccount } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { logger } from "../../../services/logger.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { isErrorStatus, isFailure } from "../../shared/errorStatus.ts";
import { resolveDeezerAlbumToMbid } from "../../../services/apiClients/index.ts";
import {
  recordAlbumRequested,
  recordAlbumSearchCompleted,
} from "../../../services/aurralHistoryService.ts";

type AlbumFailure = { error?: string; statusCode?: number; retryAfterSeconds?: number };

const sendFailure = <E extends AppEnv>(
  c: Context<E>,
  { error, statusCode, ...details }: AlbumFailure,
) => {
  if (details.retryAfterSeconds) c.header("Retry-After", String(details.retryAfterSeconds));
  return c.json({ ...details, error }, isErrorStatus(statusCode) ? statusCode : 500);
};

const id = v.union([v.string(), v.number()]);

const listQuery = v.object({
  artistId: v.optional(v.string()),
});

const addInput = v.object({
  artistId: v.optional(id),
  releaseGroupMbid: v.optional(v.string()),
  albumName: v.optional(v.string()),
});

const requestInput = v.object({
  albumMbid: v.optional(v.nullable(v.string())),
  albumName: v.optional(v.nullable(v.string())),
  artistMbid: v.optional(v.nullable(v.string())),
  artistName: v.optional(v.nullable(v.string())),
  releaseMbid: v.optional(v.nullable(v.pipe(v.string(), v.regex(UUID_REGEX)))),
  onlyMissing: v.optional(v.boolean()),
});

const editionInput = v.object({ releaseMbid: v.pipe(v.string(), v.regex(UUID_REGEX)) });

const monitoredInput = v.object({ monitored: v.optional(v.boolean()) });

const deleteQuery = v.object({ deleteFiles: v.optional(v.string()) });

// PATCH (Hearth 2026-11-30): POST /api/library/vibe {query, size} -> a mix from the library for a phrase
// ("christmas pop", "classic christmas", "rainy day jazz"), made by the audiomuse-mixer vibe service at the
// host in VIBE_URL, with the signed-in listener's taste. Read-only: returns song ids, writes nothing.
// With VIBE_URL unset the mix routes answer 503.
const VIBE_URL = process.env.VIBE_URL || "";
// Song ids are "song:<name or id parts, URL-encoded>" and run past 200 characters for long names. A cut id matches
// no song, so ids get a wider limit than typed text (the engine accepts 1000 too).
const SONG_ID_MAX = 1000;
// The mix engine key: the engine writes it into Aurral's data folder (root-only). Sent with every engine call
// except /vibe; the engine trusts no caller by address (12-02 review).
const engineKey = (): string => {
  try {
    return readFileSync("/config/.mix_engine_key", "utf8").trim();
  } catch {
    return "";
  }
};

async function resolveAlbumMbidForAdd(
  artistId: string | number,
  releaseGroupMbid: string,
  albumName: string,
) {
  if (!releaseGroupMbid.startsWith("dz-")) return releaseGroupMbid;
  const artistName = libraryManager.getArtist(artistId)?.artistName || "";
  return resolveDeezerAlbumToMbid(artistName, albumName, releaseGroupMbid);
}

function recordAlbumRequestHistory(
  result: Awaited<ReturnType<typeof libraryManager.requestAlbumFromSearch>>,
  fallback: { albumName: string; artistName: string; artistMbid: string },
  user: AppEnv["Variables"]["user"],
) {
  const historyAlbum = {
    albumId: result.album.id,
    albumName: result.album.albumName || fallback.albumName,
    artistName: result.artist.artistName || fallback.artistName,
    artistMbid: result.artist.mbid || fallback.artistMbid,
    user,
  };
  recordAlbumRequested({
    ...historyAlbum,
    requestGroupId: result.requestGroupId || result.album.requestGroupId,
  });
  if (result.status === "available") {
    recordAlbumSearchCompleted(historyAlbum);
  }
}

export default new Hono<AppEnv>()
  .basePath("/library")
  .post("/vibe", requireAuth, requireUserAccount, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      query?: unknown;
      size?: unknown;
      context?: unknown;
    };
    const query = String(body.query ?? "")
      .trim()
      .slice(0, 200);
    const context = String(body.context ?? "")
      .trim()
      .slice(0, 200);
    if (!query) return c.json({ error: "query is required" }, 400);
    const size = Math.max(10, Math.min(100, Number(body.size) || 50));
    try {
      const r = await fetch(VIBE_URL, {
        method: "POST",
        // the key lets the engine use this listener's own taste (keyless /vibe callers get the house taste)
        headers: { "content-type": "application/json", "x-engine-key": engineKey() },
        body: JSON.stringify({
          query,
          size,
          user_id: Number(c.var.user.id),
          context: context || undefined,
        }),
        signal: AbortSignal.timeout(45000),
      });
      const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) return c.json({ error: "Mix service failed", status: r.status }, 502);
      return c.json(
        { query, count: data.count ?? 0, ids: data.ids ?? [], artists: data.artists ?? "" },
        200,
      );
    } catch {
      return c.json({ error: "Mix service unavailable" }, 503);
    }
  })
  // PATCH (Hearth 2026-12-02): POST /api/library/vibe/feedback {song, context, action: "hide"|"unhide"}: a thumbs-down
  // in a mix hides the song from that mix and similar mixes (stored by the mixer, per signed-in listener).
  .post("/vibe/feedback", requireAuth, requireUserAccount, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      song?: unknown;
      context?: unknown;
      action?: unknown;
    };
    const song = String(body.song ?? "")
      .trim()
      .slice(0, SONG_ID_MAX);
    if (!song.startsWith("song:")) return c.json({ error: "song is required" }, 400);
    const action = body.action === "unhide" ? "unhide" : "hide";
    const context = String(body.context ?? "")
      .trim()
      .slice(0, 200);
    try {
      const r = await fetch(VIBE_URL.replace(/\/vibe$/, "/feedback"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-engine-key": engineKey() },
        body: JSON.stringify({ song, context, action, user_id: Number(c.var.user.id) }),
        signal: AbortSignal.timeout(15000),
      });
      const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) return c.json({ error: "Mix service failed", status: r.status }, 502);
      return c.json({ ok: true, families: data.families ?? [] }, 200);
    } catch {
      return c.json({ error: "Mix service unavailable" }, 503);
    }
  })
  // Hearth mix engine routes for Aurral (2026-12-02). Paste into the mounted routes/library/handlers/albums.ts
  // chain (right after the /vibe/feedback route) until it moves to its own route file at the next Aurral recreate.
  // POST /api/library/mix/start    {context, n?, speaker?}                        -> engine POST /v1/start
  // POST /api/library/mix/next     {session_id?, context?, played_ids?, queue_ids?, n?} -> engine POST /v1/next
  // POST /api/library/mix/feedback {song, context, event}                         -> engine POST /v1/feedback
  // GET  /api/library/mix/why?song=&context=                                      -> engine GET /v1/why
  // The listener is always the signed-in Aurral user (c.var.user.id); a client-supplied user_id is ignored.
  // Every engine call carries the engine key (engineKey()); the engine trusts no caller by address.
  .post("/mix/:op{start|next|feedback}", requireAuth, requireUserAccount, async (c) => {
    const op = c.req.param("op");
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const str = (v: unknown, max = 200) =>
      typeof v === "string" ? v.trim().slice(0, max) : undefined;
    const ids = (v: unknown) =>
      Array.isArray(v)
        ? v
            .filter((x) => typeof x === "string")
            .slice(0, 500)
            .map((x) => (x as string).slice(0, SONG_ID_MAX))
        : undefined;
    const ctx = body.context;
    const context =
      typeof ctx === "string"
        ? str(ctx)
        : ctx && typeof ctx === "object"
          ? {
              kind: str((ctx as Record<string, unknown>).kind, 20),
              name: str((ctx as Record<string, unknown>).name),
              query: str((ctx as Record<string, unknown>).query),
              seed_ids: ids((ctx as Record<string, unknown>).seed_ids)?.slice(0, 50),
              slot: str((ctx as Record<string, unknown>).slot, 64),
              queue_id: str((ctx as Record<string, unknown>).queue_id, 64),
            }
          : undefined;
    const payload: Record<string, unknown> = { user_id: Number(c.var.user.id), context };
    if (op === "start" || op === "next")
      payload.n = Math.max(1, Math.min(50, Number(body.n) || 25));
    if (op === "start") payload.speaker = str(body.speaker, 100);
    if (op === "next") {
      payload.session_id = str(body.session_id, 64);
      payload.played_ids = ids(body.played_ids);
      payload.queue_ids = ids(body.queue_ids);
    }
    if (op === "feedback") {
      const song = str(body.song, SONG_ID_MAX);
      const event = str(body.event, 20);
      if (!song?.startsWith("song:") || !event)
        return c.json({ error: "song and event are required" }, 400);
      payload.song = song;
      payload.event = event;
      const eventId = str(body.event_id, 64);
      if (eventId) payload.event_id = eventId;
    }
    try {
      const r = await fetch(VIBE_URL.replace(/\/vibe$/, `/v1/${op}`), {
        method: "POST",
        headers: { "content-type": "application/json", "x-engine-key": engineKey() },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) return c.json({ error: "Mix engine failed", status: r.status }, 502);
      return c.json(data, 200);
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      return c.json(
        { error: isTimeout ? "Mix engine timed out" : "Mix engine unavailable" },
        isTimeout ? 504 : 503,
      );
    }
  })
  .get("/mix/why", requireAuth, requireUserAccount, async (c) => {
    const song = (c.req.query("song") ?? "").trim().slice(0, SONG_ID_MAX);
    const context = (c.req.query("context") ?? "").trim().slice(0, 200);
    if (!song.startsWith("song:")) return c.json({ error: "song is required" }, 400);
    const qs = new URLSearchParams({ user_id: String(Number(c.var.user.id)), song, context });
    try {
      const r = await fetch(VIBE_URL.replace(/\/vibe$/, `/v1/why?${qs}`), {
        headers: { "x-engine-key": engineKey() },
        signal: AbortSignal.timeout(15000),
      });
      const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) return c.json({ error: "Mix engine failed", status: r.status }, 502);
      return c.json(data, 200);
    } catch {
      return c.json({ error: "Mix engine unavailable" }, 503);
    }
  })
  .get("/albums", cacheFor(5), validate("query", listQuery), async (c) => {
    const query = c.req.valid("query");
    try {
      const { artistId } = query;
      if (!artistId) return c.json({ error: "artistId parameter is required" }, 400);

      const albums = libraryManager.getAlbums(artistId);
      return c.json(
        albums.map((album) => ({
          ...album,
          title: album.albumName,
        })),
        200,
      );
    } catch (error) {
      return c.json({ error: "Failed to fetch albums", message: asAppError(error)?.message }, 500);
    }
  })
  .post(
    "/albums",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", addInput),
    async (c) => {
      const user = c.var.user;
      try {
        const { artistId, releaseGroupMbid, albumName } = c.req.valid("json");
        if (!artistId || !releaseGroupMbid || !albumName) {
          return c.json({ error: "artistId, releaseGroupMbid, and albumName are required" }, 400);
        }

        const mbid = await resolveAlbumMbidForAdd(artistId, releaseGroupMbid, albumName);
        if (!mbid) {
          return c.json(
            { error: "Could not resolve metadata for this album. Try a different album." },
            400,
          );
        }

        const album = await libraryManager.addAlbum(artistId, mbid, albumName, { user });
        if (isFailure(album)) {
          logger.error("library", `Failed to add album ${albumName}:`, { message: album.error });
          return c.json(
            { error: "Failed to add album", message: album.error, code: album.code || null },
            isErrorStatus(album.statusCode) ? album.statusCode : 503,
          );
        }
        recordAlbumRequested({
          albumId: album.id,
          requestGroupId: album.requestGroupId,
          albumName: album.albumName || albumName,
          artistName: album.artistName,
          artistMbid: album.artistMbid,
          user,
        });
        return c.json({ ...album, queued: false }, 201);
      } catch (error) {
        return c.json({ error: "Failed to add album", message: asAppError(error)?.message }, 500);
      }
    },
  )
  .post(
    "/albums/request",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", requestInput),
    async (c) => {
      const user = c.var.user;
      try {
        const { albumMbid, albumName, artistMbid, artistName, releaseMbid, onlyMissing } =
          c.req.valid("json");
        if (!albumMbid || !albumName || !artistMbid || !artistName) {
          return c.json(
            { error: "albumMbid, albumName, artistMbid, and artistName are required" },
            400,
          );
        }

        const result = await libraryManager.requestAlbumFromSearch({
          albumMbid,
          albumName,
          artistName,
          artistMbid,
          releaseMbid,
          user,
          onlyMissing,
        });
        recordAlbumRequestHistory(result, { albumName, artistName, artistMbid }, user);
        return c.json({ ...result, queued: result.jobIds.length > 0 }, 201);
      } catch (error) {
        const failure = asAppError(error);
        return c.json(
          {
            error: failure?.message || "Failed to request album",
            code: failure?.code || null,
          },
          isErrorStatus(failure?.statusCode) ? failure.statusCode : 500,
        );
      }
    },
  )
  .get("/albums/:albumId/status", noCache, (c) => {
    try {
      const result = libraryManager.getAlbumStatus(c.req.param("albumId"), c.var.user);
      if (isFailure(result)) return sendFailure(c, result);
      return c.json(result, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to fetch album status", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .put(
    "/albums/:albumId",
    requireAuth,
    requirePermission("changeMonitoring"),
    validate("json", monitoredInput),
    async (c) => {
      try {
        const result = await libraryManager.setAlbumMonitoring(
          c.req.param("albumId"),
          c.req.valid("json"),
        );
        if (isFailure(result)) return sendFailure(c, result);
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to update album monitoring", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .delete(
    "/albums/:albumId",
    requireAuth,
    requirePermission("deleteAlbum"),
    validate("query", deleteQuery),
    async (c) => {
      try {
        const result = await libraryManager.deleteAlbum(
          c.req.param("albumId"),
          c.req.valid("query").deleteFiles === "true",
        );
        if (isFailure(result)) return sendFailure(c, result);
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to remove album", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .put(
    "/albums/:albumId/edition",
    requireAuth,
    requirePermission("editAlbumMetadata"),
    validate("json", editionInput),
    async (c) => {
      try {
        const result = await libraryManager.setAlbumEdition(
          c.req.param("albumId"),
          c.req.valid("json").releaseMbid,
        );
        if (isFailure(result)) return sendFailure(c, result);
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to change the album edition", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .post(
    "/albums/:albumId/refresh-tags",
    requireAuth,
    requirePermission("editAlbumMetadata"),
    async (c) => {
      try {
        const result = await libraryManager.refreshAlbumTags(c.req.param("albumId"));
        if (isFailure(result)) return sendFailure(c, result);
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to refresh album tags", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .post("/albums/:albumId/cancel", requireAuth, async (c) => {
    try {
      const result = await libraryManager.cancelAlbum(c.req.param("albumId"), c.var.user);
      if (isFailure(result)) return sendFailure(c, result);
      return c.json(result, 200);
    } catch (error) {
      return c.json({ error: "Failed to cancel album", message: asAppError(error)?.message }, 500);
    }
  })
  .get("/albums/:id", cacheFor(120), async (c) => {
    try {
      const album = libraryManager.getAlbumById(c.req.param("id"));
      if (!album) return c.json({ error: "Album not found" }, 404);
      return c.json(album, 200);
    } catch (error) {
      return c.json({ error: "Failed to fetch album", message: asAppError(error)?.message }, 500);
    }
  });
