import type { Statement } from "better-sqlite3";
import { db } from "../config/db-sqlite.ts";
import {
  createLibrarySearchTriggers,
  dropLibrarySearchTriggers,
  populateLibrarySearchDocuments,
} from "../config/library-search-index.ts";
import { parseSearchQuery, searchDocument, searchKey } from "../../lib/searchText.ts";
import type {
  LibraryAlbumsRow,
  LibraryAlbumTracksRow,
  LibraryArtistsRow,
  LibraryTracksRow,
} from "../db/rows.ts";

const indexAvailable = Boolean(
  db
    .prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get("library_search_fts"),
);

export const hasLibrarySearchIndex = () => indexAvailable;

export function parseLibrarySearch(value: unknown) {
  const query = parseSearchQuery(value);
  if (!query) return null;
  const trigrams = new Set<string>();
  for (const term of query.terms) {
    for (let index = 0; index <= term.length - 3 && trigrams.size < 32; index += 1) {
      trigrams.add(`"${term.slice(index, index + 3).replaceAll('"', '""')}"`);
    }
  }
  return {
    ...query,
    indexed: indexAvailable,
    match: indexAvailable && trigrams.size ? [...trigrams].join(" AND ") : null,
  };
}

export type LibrarySearch = NonNullable<ReturnType<typeof parseLibrarySearch>>;

type SearchDocumentRow = [string, number, string, string, string, string, string];
let upsertDocument: Statement<SearchDocumentRow> | undefined;
let selectArtistForSearchStmt:
  | Statement<[number], Pick<LibraryArtistsRow, "id" | "name">>
  | undefined;
let selectArtistAlbumsForSearchStmt: Statement<[number], Pick<LibraryAlbumsRow, "id">> | undefined;
let selectAlbumTrackIdsForSearchStmt:
  | Statement<[number], Pick<LibraryAlbumTracksRow, "track_id">>
  | undefined;
let selectAlbumForSearchStmt:
  | Statement<
      [number],
      Pick<LibraryAlbumsRow, "id" | "title" | "album_artist"> & { artist_name: string }
    >
  | undefined;
let selectTrackForSearchStmt:
  | Statement<
      [number],
      Pick<LibraryTracksRow, "id" | "title"> & {
        artist_name: string;
        album_name: string;
        document_fields: string | null;
      }
    >
  | undefined;
let deleteSearchDocumentStmt: Statement<[string, number]> | undefined;
let markSearchIndexDirtyStmt: Statement<[string]> | undefined;
let clearSearchIndexDirtyStmt: Statement<[string]> | undefined;
let isSearchIndexDirtyStmt: Statement<[string], { value: string }> | undefined;

const SEARCH_INDEX_DIRTY_KEY = "librarySearchIndexDirty";

export function markLibrarySearchIndexDirty() {
  if (!indexAvailable) return;
  markSearchIndexDirtyStmt ??= db.prepare<[string]>(
    `INSERT INTO settings (key, value) VALUES (?, '1')
     ON CONFLICT(key) DO UPDATE SET value = '1' WHERE value IS NOT '1'`,
  );
  markSearchIndexDirtyStmt.run(SEARCH_INDEX_DIRTY_KEY);
}

export function isLibrarySearchIndexDirty() {
  if (!indexAvailable) return false;
  isSearchIndexDirtyStmt ??= db.prepare<[string], { value: string }>(
    "SELECT value FROM settings WHERE key = ?",
  );
  // "refreshing" (LOCAL PATCH) also means out of date, until the refresh ends.
  return Boolean(isSearchIndexDirtyStmt.get(SEARCH_INDEX_DIRTY_KEY)?.value);
}

export function hasCompleteTrackSearchIndex() {
  return indexAvailable && !isLibrarySearchIndexDirty();
}

function upsertSearchDocument(
  kind: string,
  id: number,
  title: string,
  artistName: string,
  albumName: string,
  ...documentFields: unknown[]
) {
  if (!indexAvailable) return false;
  upsertDocument ??= db.prepare<SearchDocumentRow>(
    `INSERT INTO library_search_documents
       (entity_kind, entity_id, title, artist_name, album_name, title_key, search_text)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entity_kind, entity_id) DO UPDATE SET
       title = excluded.title,
       artist_name = excluded.artist_name,
       album_name = excluded.album_name,
       title_key = excluded.title_key,
       search_text = excluded.search_text
     WHERE title IS NOT excluded.title
        OR artist_name IS NOT excluded.artist_name
        OR album_name IS NOT excluded.album_name
        OR search_text IS NOT excluded.search_text`,
  );
  return (
    upsertDocument.run(
      kind,
      id,
      title,
      artistName,
      albumName,
      searchKey(title),
      searchDocument(title, ...documentFields),
    ).changes > 0
  );
}

export function syncLibrarySearchArtist(artistId: unknown) {
  if (!indexAvailable) return false;
  selectArtistForSearchStmt ??= db.prepare<[number], Pick<LibraryArtistsRow, "id" | "name">>(
    "SELECT id, name FROM library_artists WHERE id = ?",
  );
  const artist = selectArtistForSearchStmt.get(Number(artistId));
  if (!artist) return false;
  const changed = upsertSearchDocument("artist", artist.id, artist.name, "", "");
  if (!changed) return false;
  selectArtistAlbumsForSearchStmt ??= db.prepare<[number], Pick<LibraryAlbumsRow, "id">>(
    "SELECT id FROM library_albums WHERE artist_id = ?",
  );
  selectAlbumTrackIdsForSearchStmt ??= db.prepare<
    [number],
    Pick<LibraryAlbumTracksRow, "track_id">
  >("SELECT track_id FROM library_album_tracks WHERE album_id = ?");
  for (const album of selectArtistAlbumsForSearchStmt.all(artist.id)) {
    syncLibrarySearchAlbum(album.id);
    for (const track of selectAlbumTrackIdsForSearchStmt.all(album.id)) {
      syncLibrarySearchTrack(track.track_id);
    }
  }
  return true;
}

export function syncLibrarySearchAlbum(albumId: unknown) {
  if (!indexAvailable) return false;
  selectAlbumForSearchStmt ??= db.prepare<
    [number],
    Pick<LibraryAlbumsRow, "id" | "title" | "album_artist"> & { artist_name: string }
  >(
    `SELECT album.id, album.title, album.album_artist, artist.name AS artist_name
     FROM library_albums AS album
     JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE album.id = ?`,
  );
  const album = selectAlbumForSearchStmt.get(Number(albumId));
  if (!album) return false;
  return upsertSearchDocument(
    "album",
    album.id,
    album.title,
    `${album.artist_name || ""} ${album.album_artist || ""}`.trim(),
    "",
    album.artist_name,
    album.album_artist,
  );
}

export function syncLibrarySearchTrack(trackId: unknown) {
  if (!indexAvailable) return false;
  selectTrackForSearchStmt ??= db.prepare<
    [number],
    Pick<LibraryTracksRow, "id" | "title"> & {
      artist_name: string;
      album_name: string;
      document_fields: string | null;
    }
  >(
    `SELECT
       track.id,
       track.title,
       trim(coalesce(track.artist_name, '') || ' ' || coalesce(group_concat(DISTINCT artist.name), '')) AS artist_name,
       trim(coalesce(group_concat(DISTINCT album.title), '') || ' ' || coalesce(group_concat(DISTINCT album.album_artist), '')) AS album_name,
       coalesce(track.artist_name, '') || char(31) ||
         coalesce(group_concat(DISTINCT artist.name || char(31)), '') ||
         coalesce(group_concat(DISTINCT album.title || char(31)), '') ||
         coalesce(group_concat(DISTINCT album.album_artist || char(31)), '') AS document_fields
     FROM library_tracks AS track
     LEFT JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
     LEFT JOIN library_albums AS album ON album.id = album_track.album_id
     LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
     WHERE track.id = ?
     GROUP BY track.id`,
  );
  const track = selectTrackForSearchStmt.get(Number(trackId));
  if (!track) return false;
  return upsertSearchDocument(
    "track",
    track.id,
    track.title,
    track.artist_name || "",
    track.album_name || "",
    track.document_fields,
  );
}

export function removeLibrarySearchDocument(entityKind: unknown, entityId: unknown) {
  if (!indexAvailable) return false;
  deleteSearchDocumentStmt ??= db.prepare<[string, number]>(
    "DELETE FROM library_search_documents WHERE entity_kind = ? AND entity_id = ?",
  );
  return deleteSearchDocumentStmt.run(String(entityKind || ""), Number(entityId)).changes > 0;
}

export function rebuildLibrarySearchIndex() {
  if (!indexAvailable) return false;
  clearSearchIndexDirtyStmt ??= db.prepare<[string]>("DELETE FROM settings WHERE key = ?");
  db.transaction(() => {
    dropLibrarySearchTriggers(db);
    db.prepare("DELETE FROM library_search_documents").run();
    populateLibrarySearchDocuments(db);
    db.prepare("INSERT INTO library_search_fts(library_search_fts) VALUES ('rebuild')").run();
    createLibrarySearchTriggers(db);
    clearSearchIndexDirtyStmt?.run(SEARCH_INDEX_DIRTY_KEY);
  })();
  return true;
}

// LOCAL PATCH (library scan stall) ---------------------------------------
// rebuildLibrarySearchIndex rewrites every document and the whole FTS index
// in one write transaction, 11 to 16 seconds on a 100k-track Library, and
// every other process's write (the app's own requests included) waits that
// long or fails with "database is locked". A scan instead brings the
// documents up to date a page of entities at a time: each page is compared
// outside any transaction and only a page that differs is rewritten, in a
// short transaction of its own, with the event loop free between pages. The
// documents' triggers keep the FTS index in step row by row, so the end state
// matches a rebuild's (document row IDs aside).
const SEARCH_KINDS = ["artist", "album", "track"] as const;
type SearchKind = (typeof SEARCH_KINDS)[number];
const SEARCH_KIND_LIST = SEARCH_KINDS.map((kind) => `'${kind}'`).join(", ");
type SearchDocument = {
  entity_id: number;
  title: string;
  artist_name: string;
  album_name: string;
  title_key: string;
  search_text: string;
};

// The same documents populateLibrarySearchDocuments writes, for the
// entities with IDs above the first parameter, up to the second.
const DESIRED_DOCUMENTS_SQL: Record<SearchKind, string> = {
  artist: `SELECT artist.id AS entity_id, artist.name AS title, '' AS artist_name,
      '' AS album_name, aurral_search_key(artist.name) AS title_key,
      aurral_search_document(artist.name) AS search_text
    FROM library_artists AS artist
    WHERE artist.id > @after AND artist.id <= @upTo
    ORDER BY artist.id LIMIT @limit`,
  album: `SELECT album.id AS entity_id, album.title AS title,
      trim(coalesce(artist.name, '') || ' ' || coalesce(album.album_artist, '')) AS artist_name,
      '' AS album_name, aurral_search_key(album.title) AS title_key,
      aurral_search_document(album.title, artist.name, album.album_artist) AS search_text
    FROM library_albums AS album
    JOIN library_artists AS artist ON artist.id = album.artist_id
    WHERE album.id > @after AND album.id <= @upTo
    ORDER BY album.id LIMIT @limit`,
  track: `SELECT track.id AS entity_id, track.title AS title,
      trim(coalesce(track.artist_name, '') || ' ' || coalesce(group_concat(DISTINCT artist.name), '')) AS artist_name,
      trim(coalesce(group_concat(DISTINCT album.title), '') || ' ' || coalesce(group_concat(DISTINCT album.album_artist), '')) AS album_name,
      aurral_search_key(track.title) AS title_key,
      aurral_search_document(
        track.title,
        track.artist_name,
        group_concat(DISTINCT artist.name || char(31)),
        group_concat(DISTINCT album.title || char(31)),
        group_concat(DISTINCT album.album_artist || char(31))
      ) AS search_text
    FROM library_tracks AS track
    LEFT JOIN library_album_tracks AS album_track ON album_track.track_id = track.id
    LEFT JOIN library_albums AS album ON album.id = album_track.album_id
    LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
    WHERE track.id > @after AND track.id <= @upTo
    GROUP BY track.id
    ORDER BY track.id LIMIT @limit`,
};
type PageQuery = { after: number; upTo: number; limit: number };
type RangeQuery = { kind: SearchKind; after: number; upTo: number };
let refreshStatements:
  | {
      desired: Record<SearchKind, Statement<[PageQuery], SearchDocument>>;
      stored: Statement<[RangeQuery], SearchDocument>;
      upsert: Statement<[SearchDocument & { kind: SearchKind }]>;
      remove: Statement<[{ kind: SearchKind; id: number }]>;
      anyAbove: Statement<[{ kind: SearchKind; after: number }], { 1: number }>;
      removeAbove: Statement<[{ kind: SearchKind; after: number }]>;
      anyOtherKind: Statement<[], { 1: number }>;
      removeOtherKinds: Statement<[]>;
      startRefresh: Statement<[string]>;
      endRefresh: Statement<[string]>;
    }
  | undefined;

function prepareRefresh() {
  if (refreshStatements) return refreshStatements;
  db.function("aurral_search_key", { deterministic: true }, searchKey);
  db.function("aurral_search_document", { deterministic: true, varargs: true }, searchDocument);
  refreshStatements = {
    desired: {
      artist: db.prepare<[PageQuery], SearchDocument>(DESIRED_DOCUMENTS_SQL.artist),
      album: db.prepare<[PageQuery], SearchDocument>(DESIRED_DOCUMENTS_SQL.album),
      track: db.prepare<[PageQuery], SearchDocument>(DESIRED_DOCUMENTS_SQL.track),
    },
    stored: db.prepare<[RangeQuery], SearchDocument>(
      `SELECT entity_id, title, artist_name, album_name, title_key, search_text
       FROM library_search_documents
       WHERE entity_kind = @kind AND entity_id > @after AND entity_id <= @upTo`,
    ),
    upsert: db.prepare<[SearchDocument & { kind: SearchKind }]>(
      `INSERT INTO library_search_documents
         (entity_kind, entity_id, title, artist_name, album_name, title_key, search_text)
       VALUES (@kind, @entity_id, @title, @artist_name, @album_name, @title_key, @search_text)
       ON CONFLICT(entity_kind, entity_id) DO UPDATE SET
         title = excluded.title,
         artist_name = excluded.artist_name,
         album_name = excluded.album_name,
         title_key = excluded.title_key,
         search_text = excluded.search_text`,
    ),
    remove: db.prepare<[{ kind: SearchKind; id: number }]>(
      "DELETE FROM library_search_documents WHERE entity_kind = @kind AND entity_id = @id",
    ),
    anyAbove: db.prepare<[{ kind: SearchKind; after: number }], { 1: number }>(
      "SELECT 1 FROM library_search_documents WHERE entity_kind = @kind AND entity_id > @after LIMIT 1",
    ),
    removeAbove: db.prepare<[{ kind: SearchKind; after: number }]>(
      "DELETE FROM library_search_documents WHERE entity_kind = @kind AND entity_id > @after",
    ),
    anyOtherKind: db.prepare<[], { 1: number }>(
      `SELECT 1 FROM library_search_documents WHERE entity_kind NOT IN (${SEARCH_KIND_LIST}) LIMIT 1`,
    ),
    removeOtherKinds: db.prepare<[]>(
      `DELETE FROM library_search_documents WHERE entity_kind NOT IN (${SEARCH_KIND_LIST})`,
    ),
    startRefresh: db.prepare<[string]>("UPDATE settings SET value = 'refreshing' WHERE key = ?"),
    endRefresh: db.prepare<[string]>(
      "DELETE FROM settings WHERE key = ? AND value = 'refreshing'",
    ),
  };
  return refreshStatements;
}

const sameDocument = (left: SearchDocument, right: SearchDocument) =>
  left.title === right.title &&
  left.artist_name === right.artist_name &&
  left.album_name === right.album_name &&
  left.title_key === right.title_key &&
  left.search_text === right.search_text;

// The writes that bring the stored documents of a range to the wanted ones.
function documentChanges(desired: SearchDocument[], stored: SearchDocument[]) {
  const storedById = new Map(stored.map((document) => [document.entity_id, document]));
  const wantedIds = new Set(desired.map((document) => document.entity_id));
  return {
    upserts: desired.filter((document) => {
      const current = storedById.get(document.entity_id);
      return !current || !sameDocument(current, document);
    }),
    removals: stored.filter((document) => !wantedIds.has(document.entity_id)),
  };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function refreshLibrarySearchIndex({ pageSize = 500 } = {}) {
  if (!indexAvailable) return false;
  const statements = prepareRefresh();
  // A change that marks the index out of date while this runs may touch a page
  // already passed, so only the mark this refresh took over is cleared.
  if (isLibrarySearchIndexDirty()) statements.startRefresh.run(SEARCH_INDEX_DIRTY_KEY);
  // Only a write that has something to do takes the database.
  if (statements.anyOtherKind.get()) statements.removeOtherKinds.run();
  for (const kind of SEARCH_KINDS) {
    let after = 0;
    for (;;) {
      const page = statements.desired[kind].all({
        after,
        upTo: Number.MAX_SAFE_INTEGER,
        limit: pageSize,
      });
      if (page.length === 0) break;
      const upTo = page.at(-1)!.entity_id;
      const range = { kind, after, upTo };
      const { upserts, removals } = documentChanges(page, statements.stored.all(range));
      if (upserts.length > 0 || removals.length > 0) {
        // Read again inside the transaction, so a change another process
        // made since the comparison is not overwritten with older text.
        db.transaction(() => {
          const changes = documentChanges(
            statements.desired[kind].all({ after, upTo, limit: -1 }),
            statements.stored.all(range),
          );
          for (const document of changes.upserts) statements.upsert.run({ ...document, kind });
          for (const document of changes.removals) {
            statements.remove.run({ kind, id: document.entity_id });
          }
        })();
      }
      after = upTo;
      await nextTurn();
    }
    if (statements.anyAbove.get({ kind, after })) statements.removeAbove.run({ kind, after });
  }
  if (isLibrarySearchIndexDirty()) statements.endRefresh.run(SEARCH_INDEX_DIRTY_KEY);
  return true;
}
