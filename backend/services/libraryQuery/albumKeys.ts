import { db, getLibraryRevision } from "../../config/db-sqlite.ts";
import { albumMediaCondition, LIBRARY_VIEW, type LibraryAvailability } from "./core.ts";
import { pageMediaExists } from "./pageSql.ts";

// Fork-only: every library album with its song counts, in one response: the albums and counts a
// kind=albums page shows, read with two queries, so albums added while a caller pages through the
// library can't shift a page and drop out of its list.
// Each entry: [albumArtist, title, releaseGroupMbid, mbid, trackCount, availableTrackCount].
export type LibraryAlbumKey = [string, string, string | null, string | null, number, number];
export type LibraryAlbumKeys = { revision: number; albums: LibraryAlbumKey[] };

type AlbumRow = {
  id: number;
  album_artist: string | null;
  title: string | null;
  release_group_mbid: string | null;
  mbid: string | null;
};
type CountRow = { album_id: number; track_count: number; available_track_count: number };

let cached: LibraryAlbumKeys | null = null;

const id = (value: string | null) => (value && value.trim() ? value.trim() : null);

export function getLibraryAlbumKeys(
  availableOnly: LibraryAvailability = LIBRARY_VIEW,
): LibraryAlbumKeys {
  const revision = getLibraryRevision();
  if (cached?.revision === revision && availableOnly === LIBRARY_VIEW) return cached;
  const media = pageMediaExists("albums", null, availableOnly);
  const albums = db
    .prepare<unknown[], AlbumRow>(
      `SELECT album.id, album.album_artist, album.title, album.release_group_mbid, album.mbid
       FROM library_albums AS album
       JOIN library_artists AS artist ON artist.id = album.artist_id
       WHERE ${media.sql}`,
    )
    .all(...media.parameters);
  // the same counts getAlbumStats gives a page, for every album at once
  const counts = new Map(
    db
      .prepare<[], CountRow>(
        `SELECT
           album_track.album_id AS album_id,
           COUNT(DISTINCT album_track.track_id) AS track_count,
           COUNT(DISTINCT CASE WHEN media.available = 1 THEN album_track.track_id END) AS available_track_count
         FROM library_album_tracks AS album_track
         LEFT JOIN library_media_files AS media
           ON media.track_id = album_track.track_id AND ${albumMediaCondition("media", "album_track")}
         GROUP BY album_track.album_id`,
      )
      .all()
      .map((row) => [row.album_id, row]),
  );
  const result: LibraryAlbumKeys = {
    revision,
    albums: albums.map((album) => {
      const count = counts.get(album.id);
      return [
        album.album_artist ?? "",
        album.title ?? "",
        id(album.release_group_mbid),
        id(album.mbid),
        Number(count?.track_count ?? 0),
        Number(count?.available_track_count ?? 0),
      ];
    }),
  };
  if (availableOnly === LIBRARY_VIEW) cached = result;
  return result;
}

export function resetLibraryAlbumKeysCache() {
  cached = null;
}
