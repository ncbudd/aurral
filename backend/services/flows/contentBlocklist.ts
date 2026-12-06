import { readFileSync, statSync } from "node:fs";
import { logger } from "../logger.ts";

// Fork-only: an operator-kept list of artists, and of single albums by an artist, that flows never pick.
// Off unless AURRAL_FLOW_BLOCKLIST names a readable file. One rule per line, tab-separated:
//   artist<TAB><artist name>
//   album<TAB><artist name><TAB><album title>
// Lines starting with # are comments. Names are compared after normalizeBlocklistName, so the file may
// hold either the plain names or their normalized form.

type Blocklist = { artists: Set<string>; albums: Map<string, Set<string>> };

const EMPTY: Blocklist = { artists: new Set(), albums: new Map() };
const RECHECK_MS = 60_000;

let cached: { path: string; mtimeMs: number; list: Blocklist } | null = null;
let checkedAt = 0;

export const normalizeBlocklistName = (value: unknown) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// "Precious Memories (Deluxe Edition)" and "Precious Memories [Live]" count as the album "Precious Memories"
const albumKeys = (album: unknown) => {
  const raw = String(album ?? "");
  const full = normalizeBlocklistName(raw);
  const bare = normalizeBlocklistName(raw.replace(/\s*[([][^)\]]*[)\]]\s*/g, " "));
  return [...new Set([full, bare].filter(Boolean))];
};

export const parseBlocklist = (text: string): Blocklist => {
  const list: Blocklist = { artists: new Set(), albums: new Map() };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const [kind, artist, album] = line.split("\t");
    const artistKey = normalizeBlocklistName(artist);
    if (!artistKey) continue;
    if (kind?.trim() === "artist") list.artists.add(artistKey);
    else if (kind?.trim() === "album") {
      const albumKey = normalizeBlocklistName(album);
      if (!albumKey) continue;
      const albums = list.albums.get(artistKey) ?? new Set<string>();
      albums.add(albumKey);
      list.albums.set(artistKey, albums);
    }
  }
  return list;
};

export const loadFlowBlocklist = (now = Date.now()): Blocklist => {
  const path = String(process.env.AURRAL_FLOW_BLOCKLIST || "").trim();
  if (!path) return EMPTY;
  if (cached?.path === path && now - checkedAt < RECHECK_MS) return cached.list;
  checkedAt = now;
  try {
    const { mtimeMs } = statSync(path);
    if (cached?.path === path && cached.mtimeMs === mtimeMs) return cached.list;
    const list = parseBlocklist(readFileSync(path, "utf8"));
    cached = { path, mtimeMs, list };
    logger.info("flows", "Flow blocklist loaded", {
      artists: list.artists.size,
      albums: [...list.albums.values()].reduce((sum, set) => sum + set.size, 0),
    });
    return list;
  } catch (error) {
    if (!cached || cached.path !== path) {
      logger.warn("flows", "Flow blocklist could not be read; flows are not filtered", {
        error: error instanceof Error ? error.message : String(error),
      });
      cached = { path, mtimeMs: -1, list: EMPTY };
    }
    return cached.list;
  }
};

export type BlocklistCandidate = {
  artistName?: string | null;
  albumName?: string | null;
  artistAliases?: readonly string[] | null;
};

export const isBlockedByList = (candidate: BlocklistCandidate, list: Blocklist) => {
  if (list.artists.size === 0 && list.albums.size === 0) return false;
  const artists = [candidate.artistName, ...(candidate.artistAliases ?? [])]
    .map(normalizeBlocklistName)
    .filter(Boolean);
  if (artists.some((artist) => list.artists.has(artist))) return true;
  if (!candidate.albumName) return false;
  const keys = albumKeys(candidate.albumName);
  return artists.some((artist) => {
    const albums = list.albums.get(artist);
    return !!albums && keys.some((key) => albums.has(key));
  });
};

export const resetFlowBlocklistCache = () => {
  cached = null;
  checkedAt = 0;
};
