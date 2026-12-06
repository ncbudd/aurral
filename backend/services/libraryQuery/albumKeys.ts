import { getLibraryRevision } from "../../config/db-sqlite.ts";
import { toPublicLibraryPage } from "../publicLibrary.ts";
import { MAX_PAGE_SIZE } from "./core.ts";
import { getLibraryPage, LIBRARY_VIEW } from "../libraryQueryService.ts";

// Fork-only: every library album with its song counts, in one response. The same albums and counts
// a kind=albums page shows, read in one synchronous pass, so albums added while a caller pages
// through the library can't shift a page and drop out of its list.
// Each entry: [albumArtist, title, releaseGroupMbid, mbid, trackCount, availableTrackCount].
export type LibraryAlbumKey = [string, string, string | null, string | null, number, number];
export type LibraryAlbumKeys = { revision: number; albums: LibraryAlbumKey[] };

const MAX_PAGES = 5_000;
let cached: LibraryAlbumKeys | null = null;

const text = (value: unknown) => (typeof value === "string" ? value : "");
const id = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;

export function getLibraryAlbumKeys(): LibraryAlbumKeys {
  const revision = getLibraryRevision();
  if (cached?.revision === revision) return cached;
  const albums: LibraryAlbumKey[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = toPublicLibraryPage(
      getLibraryPage({
        kind: "albums",
        page,
        pageSize: MAX_PAGE_SIZE,
        sort: "album",
        availableOnly: LIBRARY_VIEW,
        includeGenres: false,
      }),
    );
    if (result.kind !== "albums") break;
    for (const album of result.items) {
      albums.push([
        text(album.albumArtist),
        text(album.title),
        id(album.releaseGroupMbid),
        id(album.mbid),
        count(album.trackCount),
        count(album.availableTrackCount),
      ]);
    }
    if (!result.hasMore) break;
  }
  cached = { revision, albums };
  return cached;
}

export function resetLibraryAlbumKeysCache() {
  cached = null;
}
