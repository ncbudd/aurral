import { db } from "../config/db-sqlite.ts";
import type { LibraryArtistsRow } from "../db/rows.ts";
import { musicbrainzGetArtistNameByMbid } from "./apiClients/index.ts";
import { readRawLibraryMetadata } from "./libraryMetadata.ts";
import { isSameLibraryName } from "./libraryStore/core.ts";
import { syncLibrarySearchTrack } from "./librarySearchIndex.ts";
import { upsertLibraryArtist } from "./libraryMediaStore.ts";

type CheckedArtist = Pick<
  LibraryArtistsRow,
  "id" | "identity_key" | "mbid" | "name" | "metadata_json"
>;

const ARTIST_PAGE = 200;
const LOOKUPS_PER_SCAN = 100;
const FAILED_LOOKUPS_BEFORE_STOP = 3;

const artistPageStmt = db.prepare<[number, number], CheckedArtist>(
  `SELECT id, identity_key, mbid, name, metadata_json FROM library_artists
   WHERE id > ? AND mbid IS NOT NULL
   ORDER BY id
   LIMIT ?`,
);

const fileArtistStmt = db.prepare<[string], CheckedArtist>(
  `SELECT DISTINCT artist.id, artist.identity_key, artist.mbid, artist.name, artist.metadata_json
   FROM library_media_files AS media
   JOIN library_albums AS album ON album.id = media.album_id
   JOIN library_artists AS artist ON artist.id = album.artist_id
   WHERE media.source IN ('aurral', 'readonly') AND media.path = ? AND artist.mbid IS NOT NULL`,
);

// Only files count: a listed song without one took its name from the artist.
const taggedNamesStmt = db.prepare<[string], { name: string; songs: number }>(
  `SELECT media.artist_tag AS name, COUNT(DISTINCT track.id) AS songs
   FROM library_tracks AS track
   JOIN library_media_files AS media ON media.track_id = track.id AND media.available = 1
   WHERE track.artist_mbid IS NOT NULL AND lower(track.artist_mbid) = lower(?)
     AND media.artist_tag IS NOT NULL
     AND (track.artist_mbids_json IS NULL
       OR (json_valid(track.artist_mbids_json) AND json_array_length(track.artist_mbids_json) = 1))
   GROUP BY media.artist_tag`,
);

const renameListedSongsStmt = db
  .prepare<[string, number, string, string], number>(
    `UPDATE library_tracks SET artist_name = ?, updated_at = ?
     WHERE artist_mbid IS NOT NULL AND lower(artist_mbid) = lower(?) AND artist_name = ?
       AND NOT EXISTS (
         SELECT 1 FROM library_media_files AS media WHERE media.track_id = library_tracks.id
       )
     RETURNING id`,
  )
  .pluck();

const checkedKey = (artist: CheckedArtist, name: string) => `${artist.mbid} ${name}`;

// The names the artist's own files carry, when most of them are not the
// artist's name in the Library.
function otherNamesOnFiles(artist: CheckedArtist) {
  if (!artist.mbid) return [];
  if (readRawLibraryMetadata(artist.metadata_json).nameChecked === checkedKey(artist, artist.name))
    return [];
  let total = 0;
  let own = 0;
  const others: string[] = [];
  for (const { name, songs } of taggedNamesStmt.all(artist.mbid)) {
    total += songs;
    if (isSameLibraryName(name, artist.name)) own += songs;
    else others.push(name);
  }
  return own * 2 < total ? others : [];
}

function applyCheckedName(artist: CheckedArtist, name: string) {
  const renamed = name !== artist.name;
  upsertLibraryArtist({
    identityKey: artist.identity_key,
    mbid: artist.mbid,
    name,
    metadata: { nameChecked: checkedKey(artist, name) },
    syncSearch: renamed,
    overwriteName: true,
  });
  if (!renamed || !artist.mbid) return false;
  for (const trackId of renameListedSongsStmt.all(name, Date.now(), artist.mbid, artist.name)) {
    syncLibrarySearchTrack(trackId);
  }
  return true;
}

function* checkedArtists(changedFiles: Iterable<string> | null) {
  if (changedFiles) {
    const seen = new Set<number>();
    for (const filePath of changedFiles) {
      for (const artist of fileArtistStmt.all(filePath)) {
        if (seen.has(artist.id)) continue;
        seen.add(artist.id);
        yield artist;
      }
    }
    return;
  }
  for (let after = 0; ;) {
    const page = artistPageStmt.all(after, ARTIST_PAGE);
    if (page.length === 0) return;
    yield* page;
    after = page.at(-1)?.id ?? after;
  }
}

function settledName(artist: CheckedArtist, others: string[], known: string) {
  if (isSameLibraryName(known, artist.name)) return artist.name;
  return others.some((name) => isSameLibraryName(name, known)) ? known : artist.name;
}

async function* doubtfulArtists(changedFiles: Iterable<string> | null) {
  let read = 0;
  for (const artist of checkedArtists(changedFiles)) {
    if (++read % 50 === 0) await new Promise(setImmediate);
    const others = otherNamesOnFiles(artist);
    if (others.length > 0 && artist.mbid) yield { artist, others, mbid: artist.mbid };
  }
}

// An artist takes its name from the first file that carries its ID, and that
// file may be a guest's or hold another artist's ID. When most of the artist's
// files name someone else, the metadata provider settles which name is right.
// A name none of the files carry is left alone, so a listener does not see an
// artist change to a spelling they never used.
export async function checkLibraryArtistNames(
  changedFiles: Iterable<string> | null = null,
  { newFilesWait = () => false }: { newFilesWait?: () => boolean } = {},
) {
  let changed = false;
  let lookups = 0;
  let failed = 0;
  for await (const { artist, others, mbid } of doubtfulArtists(changedFiles)) {
    if (lookups >= LOOKUPS_PER_SCAN || failed >= FAILED_LOOKUPS_BEFORE_STOP) break;
    if (newFilesWait()) break;
    lookups += 1;
    const known = await musicbrainzGetArtistNameByMbid(mbid);
    failed = known ? 0 : failed + 1;
    if (!known) continue;
    if (applyCheckedName(artist, settledName(artist, others, known))) changed = true;
  }
  return changed;
}
