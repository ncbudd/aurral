import { db, getLibraryRevision } from "../../config/db-sqlite.ts";
import { normalizeSource } from "./core.ts";
import { pageMediaExists } from "./pageSql.ts";
import type { LibraryAvailability } from "./core.ts";

// Fork-only: every library song as (artist, title), grouped by artist, in one response.
// Callers that keep an "owned song" index read this instead of paging kind=tracks 100 at a
// time. The artist is the track's own credit, else its first album's artist, the same name a
// kind=tracks page shows.
export type LibraryTrackKeys = {
  revision: number;
  songs: number;
  artists: [string, string[]][];
};

type Row = { artist: string | null; title: string | null };

const cache = new Map<string, LibraryTrackKeys>();

export function getLibraryTrackKeys({
  source,
  availableOnly,
}: {
  source?: string | null;
  availableOnly: LibraryAvailability;
}): LibraryTrackKeys {
  const sourceFilter = normalizeSource(source);
  const revision = getLibraryRevision();
  const cacheKey = JSON.stringify([sourceFilter, availableOnly]);
  const hit = cache.get(cacheKey);
  if (hit && hit.revision === revision) return hit;
  const media = pageMediaExists("tracks", sourceFilter, availableOnly);
  const rows = db
    .prepare<unknown[], Row>(
      `SELECT coalesce(
           nullif(trim(track.artist_name), ''),
           (SELECT artist.name
              FROM library_album_tracks AS album_track
              JOIN library_albums AS album ON album.id = album_track.album_id
              JOIN library_artists AS artist ON artist.id = album.artist_id
             WHERE album_track.track_id = track.id
             ORDER BY album_track.album_id
             LIMIT 1)
         ) AS artist,
         trim(track.title) AS title
       FROM library_tracks AS track
       WHERE ${media.sql}`,
    )
    .all(...media.parameters);
  const byArtist = new Map<string, Set<string>>();
  let songs = 0;
  for (const { artist, title } of rows) {
    if (!artist || !title) continue;
    const titles = byArtist.get(artist) ?? new Set<string>();
    if (!titles.has(title)) {
      titles.add(title);
      songs += 1;
    }
    byArtist.set(artist, titles);
  }
  const result: LibraryTrackKeys = {
    revision,
    songs,
    artists: [...byArtist].map(([artist, titles]) => [artist, [...titles]]),
  };
  cache.set(cacheKey, result);
  return result;
}

export function resetLibraryTrackKeysCache() {
  cache.clear();
}
