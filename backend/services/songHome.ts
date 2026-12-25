import { artistNameKey, searchDeezerTracks } from "./apiClients/deezer.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { getAlbumByMbid, searchUnifiedCatalog } from "./providers/metadataProvider.ts";
import { getYear, selectAlbumRelease } from "./providers/metadataRanking.ts";
import { searchKey, searchWords } from "../../lib/searchText.ts";
import {
  isSameSongTitle,
  withoutFeaturedArtists,
  withoutRemasterLabel,
} from "./trackMatching/titleText.ts";

// LOCAL PATCH (song home): the song database ties each song it finds to one
// release, and for many songs that is an odd one: a live bootleg, a bonus disc,
// a re-recording from decades later, or an EP that only holds a 40-second clip.
// A download follows that release and its length, so it brought the wrong
// version. When the same answer lists the song's own single, EP or album, the
// song is tied to that instead.

type CatalogAnswer = Awaited<ReturnType<typeof searchUnifiedCatalog>>;
type Song = CatalogAnswer["tracks"][number];
type Release = CatalogAnswer["albums"][number];
type Album = Awaited<ReturnType<typeof getAlbumByMbid>>;

const LOOKUP_LIMIT_MS = 1500;
const MAX_RELEASES_TRIED = 3;
// The same recording differs by a few seconds between releases.
const SAME_LENGTH_MS = 10_000;
// A release this much younger than the song's own single holds a reissue or a re-recording.
const LATER_YEARS = 3;
// Under a minute a song is an interlude or a clip; it is a clip when the song is really twice as long.
const CLIP_MAX_MS = 60_000;

export const isClipOf = (clipMs: unknown, songMs: unknown) => {
  const clip = Number(clipMs) || 0;
  return clip > 0 && clip < CLIP_MAX_MS && (Number(songMs) || 0) >= clip * 2;
};

const NOT_ITS_HOME = new Set([
  "compilation",
  "live",
  "remix",
  "dj-mix",
  "mixtape/street",
  "demo",
  "interview",
  "spokenword",
  "audio drama",
]);
const PLAIN_VERSION =
  /\s*[([](?:original|single|album|lp|7["”″]?|full[- ]length)\s+version[)\]]\s*$/iu;
const OTHER_VERSION =
  /\b(?:remix(?:ed)?|mix|edit|instrumental|karaoke|style of|made famous|cover|sped|slowed|dub|demo|acoustic|a ?cappella|reprise|re-?record(?:ed|ing))\b/iu;

const isSong = (title: string | null | undefined, wanted: string) =>
  isSameSongTitle(
    String(title || "").replace(PLAIN_VERSION, ""),
    wanted.replace(PLAIN_VERSION, ""),
  );

// "Suspicious Minds (Viva Elvis)" is not "Suspicious Minds": a version somebody picks by name
// stays that version. A remaster or "(single version)" is the song itself.
const nameOf = (title: string) =>
  searchKey(withoutRemasterLabel(withoutFeaturedArtists(title).replace(PLAIN_VERSION, "")));

const OWN_TYPES = new Set(["album", "ep", "single"]);

const hasType = (release: { secondaryTypes: string[] }, types: Set<string>) =>
  release.secondaryTypes.some((type) => types.has(type.toLowerCase()));

const LIVE = new Set(["live"]);
const NOT_ITS_OWN = new Set([...NOT_ITS_HOME].filter((type) => type !== "live"));

function ownReleases(song: Song, releases: Release[]) {
  return releases
    .filter(
      (release) =>
        release.id &&
        release.id !== song.albumId &&
        release.artistId === song.artistId &&
        OWN_TYPES.has(release.type.toLowerCase()) &&
        !hasType(release, NOT_ITS_OWN) &&
        // A single is named after its songs: "Please Come Home for Christmas / Funky New Year".
        isSong(release.title.split(" / ")[0], song.title),
    )
    .sort(
      (left, right) =>
        Number(hasType(left, LIVE)) - Number(hasType(right, LIVE)) ||
        String(left.releaseDate || "9999").localeCompare(String(right.releaseDate || "9999")) ||
        right.listeners - left.listeners,
    );
}

function isAtHome(song: Song, album: Album) {
  if (hasType(album, NOT_ITS_HOME)) return false;
  // Without a tracklist nothing speaks against the album.
  const tracks = selectAlbumRelease(album)?.tracks ?? [];
  return (
    tracks.length === 0 ||
    tracks.some(
      (track) => track.recordingId === song.recordingId || isSong(track.title, song.title),
    )
  );
}

async function usualLengthMs(song: Song, signal: AbortSignal) {
  const queries = [
    `artist:"${song.artistName}" track:"${song.title.replaceAll('"', "")}"`,
    `${song.artistName} ${song.title}`,
  ];
  for (const query of queries) {
    const found = (await searchDeezerTracks(query, { signal })).filter(
      (entry) =>
        Number(entry.duration) > 0 &&
        artistNameKey(entry.artist?.name) === artistNameKey(song.artistName) &&
        !OTHER_VERSION.test(entry.title) &&
        isSong(entry.title_short || entry.title, song.title),
    );
    const plain = found.filter((entry) => isSong(entry.title, song.title));
    const [best] = (plain.length ? plain : found).sort(
      (left, right) => (right.rank ?? 0) - (left.rank ?? 0),
    );
    if (best?.duration) return best.duration * 1000;
  }
  return null;
}

async function songOnRelease(
  song: Song,
  release: Release,
  lengthMs: number | null,
  signal: AbortSignal,
) {
  const album = await getAlbumByMbid(String(release.id), { signal });
  const tracks = album.releases
    .filter((entry) => !entry.status || entry.status.toLowerCase() === "official")
    .flatMap((entry) => entry.tracks)
    .filter((track) => track.recordingId && nameOf(track.title) === nameOf(song.title));
  const gap = (track: (typeof tracks)[number]) =>
    track.durationMs && lengthMs ? Math.abs(track.durationMs - lengthMs) : null;
  const [timed] = tracks
    .filter((track) => (gap(track) ?? Infinity) <= SAME_LENGTH_MS)
    .sort((left, right) => (gap(left) ?? 0) - (gap(right) ?? 0));
  const track = timed ?? tracks.find((entry) => !entry.durationMs || !lengthMs);
  return track ? { track, sure: Boolean(timed) } : null;
}

async function findHome(song: Song, releases: Release[], signal: AbortSignal): Promise<Song> {
  if (!song.albumId || !song.artistId) return song;
  const own = ownReleases(song, releases);
  if (own.length === 0) return song;
  const album = await getAlbumByMbid(song.albumId, { signal });
  const year = Number(getYear(album.releaseDate)) || null;
  const isEarlier = (release: Release) => {
    const released = Number(getYear(release.releaseDate)) || null;
    return Boolean(year && released && released <= year - LATER_YEARS);
  };
  const mayBeClip = (song.durationMs ?? 0) > 0 && (song.durationMs ?? 0) < CLIP_MAX_MS;
  const atHome = isAtHome(song, album);
  if (atHome && !mayBeClip && !own.some(isEarlier)) return song;

  const usual = await usualLengthMs(song, signal);
  const clip = isClipOf(song.durationMs, usual);
  const candidates = atHome && !clip ? own.filter(isEarlier) : own;
  // A length nobody confirms is the song's own, unless it could be a clip's.
  const length = usual ?? (mayBeClip ? null : song.durationMs);
  const found = await Promise.all(
    candidates.slice(0, MAX_RELEASES_TRIED).map(async (release) => ({
      release,
      match: await songOnRelease(song, release, length, signal).catch(() => null),
    })),
  );
  const best = found.find(({ match }) => match?.sure) ?? found.find(({ match }) => match);
  if (!best?.match) return song;
  const { release, match } = best;
  return {
    ...song,
    recordingId: match.track.recordingId,
    albumId: release.id ?? null,
    albumTitle: release.title,
    cover: release.coverUrl || song.cover,
    durationMs: match.track.durationMs || length,
  };
}

/**
 * The songs with each one tied to its own release where the answer offers a better one. Not
 * `complete` when time ran out, so the next search looks again.
 */
export async function withSongHomes(
  songs: Song[],
  releases: Release[],
  signal: AbortSignal | undefined,
): Promise<{ songs: Song[]; complete: boolean }> {
  const limit = AbortSignal.timeout(LOOKUP_LIMIT_MS);
  const either = signal ? AbortSignal.any([signal, limit]) : limit;
  const checked = await Promise.all(
    songs.map((song) =>
      findHome(song, releases, either).catch((error: unknown) => {
        signal?.throwIfAborted();
        logger.debug("search", "Could not check the release of a song", {
          reason: safeLogDiagnostic(error),
        });
        return song;
      }),
    ),
  );
  return { songs: checked, complete: !limit.aborted };
}

const pairs = (value: string) =>
  Array.from({ length: Math.max(0, value.length - 1) }, (_, index) =>
    value.slice(index, index + 2),
  );

// How much two spellings share, 0 to 1, whatever the order of their words.
export function spellingLikeness(left: string, right: string) {
  const a = pairs(searchKey(left));
  const b = pairs(searchKey(right));
  if (!a.length || !b.length) return 0;
  const rest = [...b];
  let shared = 0;
  for (const pair of a) {
    const index = rest.indexOf(pair);
    if (index < 0) continue;
    rest.splice(index, 1);
    shared += 1;
  }
  return (2 * shared) / (a.length + b.length);
}

const SAME_SPELLING = 0.75;

/**
 * LOCAL PATCH (other spellings): the song database finds nothing for "Run-DMC Christmas in Hollis"
 * because it spells the name "Run-D.M.C.". Deezer's search reads such spellings, so it names the
 * song, and the song database is asked for that title by that artist.
 */
export async function searchOtherSpelling(
  text: string,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<{ text: string; answer: CatalogAnswer } | null> {
  // One word is hardly an artist and a song; often somebody is still typing.
  if (searchWords(text).length < 2) return null;
  const timeout = AbortSignal.timeout(LOOKUP_LIMIT_MS * 2);
  const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const hit = (await searchDeezerTracks(text, { signal: either })).find(
      (entry) =>
        entry.artist?.name &&
        !OTHER_VERSION.test(entry.title) &&
        spellingLikeness(text, `${entry.artist.name} ${entry.title_short || entry.title}`) >=
          SAME_SPELLING,
    );
    if (!hit) return null;
    const title = hit.title_short || hit.title;
    const artist = artistNameKey(hit.artist?.name);
    const byArtist = (name: string) => artistNameKey(name) === artist;
    const answer = await searchUnifiedCatalog(title.toLowerCase(), { limit, signal: either });
    const tracks = answer.tracks.filter(
      (track) => byArtist(track.artistName) && isSong(track.title, title),
    );
    const [song] = tracks;
    if (!song) return null;
    return {
      text: `${song.artistName} ${song.title}`,
      answer: {
        artists: [],
        albums: answer.albums.filter((album) => byArtist(album.artistName)),
        tracks,
        labels: [],
      },
    };
  } catch (error) {
    signal?.throwIfAborted();
    logger.debug("search", "Could not try another spelling", { reason: safeLogDiagnostic(error) });
    return null;
  }
}
