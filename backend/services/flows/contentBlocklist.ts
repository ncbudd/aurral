import { readFileSync, statSync } from "node:fs";
import { logger } from "../logger.ts";

// Fork-only: an operator-kept list of artists, albums and single songs that flows never pick.
// Off unless AURRAL_FLOW_BLOCKLIST names a readable file. One rule per line, tab-separated:
//   artist<TAB><artist>                every song by this artist (also when credited with others)
//   album<TAB><artist><TAB><album>     one album by an artist
//   track<TAB><artist><TAB><title>     one song by an artist
//   allow<TAB><artist><TAB><title>     one song that stays pickable even when a rule above covers it
// Lines starting with # are comments. Names are compared after normalization, so the file may hold
// plain names or normalized ones, with or without accents.

type TitleRules = Map<string, Set<string>>;
type Blocklist = {
  artists: Set<string>;
  albums: TitleRules;
  tracks: TitleRules;
  allows: TitleRules;
};

const emptyList = (): Blocklist => ({
  artists: new Set(),
  albums: new Map(),
  tracks: new Map(),
  allows: new Map(),
});
const EMPTY = emptyList();
const RECHECK_MS = 60_000;

let cached: { path: string; mtimeMs: number; list: Blocklist } | null = null;
let checkedAt = 0;

// lowercase, every character other than a-z and 0-9 becomes a space ("Från" -> "fr n")
export const normalizeBlocklistName = (value: unknown) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// accents folded first ("Från" -> "fran")
export const foldBlocklistName = (value: unknown) =>
  normalizeBlocklistName(
    String(value ?? "")
      .normalize("NFKD")
      .replace(/\p{M}+/gu, ""),
  );

const nameKeys = (value: unknown) =>
  [...new Set([normalizeBlocklistName(value), foldBlocklistName(value)])].filter(Boolean);

// "Sacred Songs (Deluxe Edition)", "Sleigh Ride [Live]" and "Sleigh Ride - 2007 Remaster" also count
// as "Sacred Songs" / "Sleigh Ride"
const titleKeys = (value: unknown) => {
  const raw = String(value ?? "");
  const bare = raw.replace(/\s*[([][^)\]]*[)\]]\s*/g, " ");
  const head = bare.replace(/\s+-\s+.*$/, "");
  return [...new Set([raw, bare, head].flatMap(nameKeys))];
};

// "A & B", "A feat. B", "A, B", "A x B", "A with B", "A / B" -> each credited artist
const CREDIT_SPLIT = /\s*(?:&|,|\/|;|\+|\bfeaturing\b|\bfeat\b\.?|\bft\b\.?|\bwith\b|\s+x\s+)\s*/i;
const creditedArtistKeys = (names: readonly (string | null | undefined)[]) => {
  const keys = new Set<string>();
  for (const name of names) {
    if (!name) continue;
    nameKeys(name).forEach((key) => keys.add(key));
    for (const part of String(name).split(CREDIT_SPLIT)) {
      nameKeys(part).forEach((key) => keys.add(key));
    }
  }
  return [...keys];
};

const addTitleRule = (rules: TitleRules, artist: unknown, title: unknown) => {
  const keys = titleKeys(title);
  if (!keys.length) return;
  for (const artistKey of nameKeys(artist)) {
    const titles = rules.get(artistKey) ?? new Set<string>();
    keys.forEach((key) => titles.add(key));
    rules.set(artistKey, titles);
  }
};

export const parseBlocklist = (text: string): Blocklist => {
  const list = emptyList();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const [rawKind, artist, title] = line.split("\t");
    const kind = rawKind?.trim();
    if (!nameKeys(artist).length) continue;
    if (kind === "artist") nameKeys(artist).forEach((key) => list.artists.add(key));
    else if (kind === "album") addTitleRule(list.albums, artist, title);
    else if (kind === "track") addTitleRule(list.tracks, artist, title);
    else if (kind === "allow") addTitleRule(list.allows, artist, title);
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
      albumArtists: list.albums.size,
      trackArtists: list.tracks.size,
      allowArtists: list.allows.size,
    });
    return list;
  } catch (error) {
    // keep the last good list if the file goes away; filter nothing only if it was never read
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
  trackName?: string | null;
  artistAliases?: readonly string[] | null;
};

const matchesTitle = (rules: TitleRules, artists: string[], title: string | null | undefined) => {
  if (!title || rules.size === 0) return false;
  const keys = titleKeys(title);
  return artists.some((artist) => {
    const titles = rules.get(artist);
    return !!titles && keys.some((key) => titles.has(key));
  });
};

export const isBlockedByList = (candidate: BlocklistCandidate, list: Blocklist) => {
  if (list.artists.size === 0 && list.albums.size === 0 && list.tracks.size === 0) return false;
  const artists = creditedArtistKeys([candidate.artistName, ...(candidate.artistAliases ?? [])]);
  if (matchesTitle(list.allows, artists, candidate.trackName)) return false;
  if (artists.some((artist) => list.artists.has(artist))) return true;
  if (matchesTitle(list.albums, artists, candidate.albumName)) return true;
  return matchesTitle(list.tracks, artists, candidate.trackName);
};

export const resetFlowBlocklistCache = () => {
  cached = null;
  checkedAt = 0;
};
