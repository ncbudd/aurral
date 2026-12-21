import { signedInAs } from "../helpers/honoApp.ts";
import assert from "node:assert/strict";
import { test, beforeAll, afterAll } from "vite-plus/test";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, libraryStore, { api }, trackKeys] = await setupIsolatedBackend(
  "fork-track-keys-route",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/libraryQuery/trackKeys.ts"),
);
const albumKeys = await import("../../backend/services/libraryQuery/albumKeys.ts");
const {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} = libraryStore;

const app = signedInAs({ id: 1, username: "test", role: "user", permissions: {} }).route("/", api);

let n = 0;
function addSong(
  artistId: number,
  albumId: number,
  title: string,
  credit: string,
  available: boolean,
) {
  n += 1;
  const track = upsertLibraryTrack({ identityKey: `t-${n}`, title, artistName: credit });
  linkLibraryAlbumTrack({ albumId, trackId: track.id, trackNumber: n });
  upsertLibraryMediaFile({
    trackId: track.id,
    albumId,
    source: "readonly",
    path: `/library/${n}.flac`,
    available,
  });
  return track;
}

beforeAll(() => {
  resetDatabase(db);
  trackKeys.resetLibraryTrackKeysCache();
  const artist = upsertLibraryArtist({ identityKey: "a1", name: "Noah Kahan" });
  const album = upsertLibraryAlbum({
    identityKey: "al1",
    artistId: artist.id,
    title: "Stick Season",
  });
  addSong(artist.id, album.id, "Stick Season", "Noah Kahan", true);
  addSong(artist.id, album.id, "Dial Drunk", "Noah Kahan with Post Malone", true);
  addSong(artist.id, album.id, "Gone Song", "Noah Kahan", false);
  // no credit of its own: the album artist names it
  addSong(artist.id, album.id, "Northern Attitude", "", true);
  // the same song on two albums counts once
  const other = upsertLibraryAlbum({ identityKey: "al2", artistId: artist.id, title: "Live" });
  addSong(artist.id, other.id, "Stick Season", "Noah Kahan", true);
});

afterAll(() => cleanupIsolatedState(isolatedState));

test("track-keys lists every available song once, grouped by artist credit", async () => {
  const response = await app.request("/library/track-keys?availableOnly=true");
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    revision: number;
    songs: number;
    artists: [string, string[]][];
  };
  const map = new Map(body.artists.map(([artist, titles]) => [artist, [...titles].sort()]));
  assert.deepEqual(map.get("Noah Kahan"), ["Northern Attitude", "Stick Season"]);
  assert.deepEqual(map.get("Noah Kahan with Post Malone"), ["Dial Drunk"]);
  assert.equal(body.songs, 3);
  assert.equal(typeof body.revision, "number");
});

test("track-keys answers 304 while the library revision is unchanged", async () => {
  const first = await app.request("/library/track-keys?availableOnly=true");
  const etag = first.headers.get("ETag");
  assert.ok(etag);
  const again = await app.request("/library/track-keys?availableOnly=true", {
    headers: { "If-None-Match": etag },
  });
  assert.equal(again.status, 304);
  const artist = upsertLibraryArtist({ identityKey: "a2", name: "Phoebe Bridgers" });
  const album = upsertLibraryAlbum({ identityKey: "al3", artistId: artist.id, title: "Punisher" });
  addSong(artist.id, album.id, "Kyoto", "Phoebe Bridgers", true);
  const changed = await app.request("/library/track-keys?availableOnly=true", {
    headers: { "If-None-Match": etag },
  });
  assert.equal(changed.status, 200);
  const body = (await changed.json()) as { artists: [string, string[]][] };
  assert.ok(
    body.artists.some(([name, titles]) => name === "Phoebe Bridgers" && titles.includes("Kyoto")),
  );
});

test("track-keys needs a signed-in caller", async () => {
  const response = await signedInAs(undefined).route("/", api).request("/library/track-keys");
  assert.equal(response.status, 401);
});

test("album-keys lists every album with its song counts, and answers 304 while unchanged", async () => {
  albumKeys.resetLibraryAlbumKeysCache();
  const artist = upsertLibraryArtist({ identityKey: "a3", name: "Khruangbin" });
  const album = upsertLibraryAlbum({
    identityKey: "al4",
    artistId: artist.id,
    title: "Mordechai",
    albumArtist: "Khruangbin",
    releaseGroupMbid: "11111111-2222-3333-4444-555555555555",
  });
  addSong(artist.id, album.id, "Time (You and I)", "Khruangbin", true);
  addSong(artist.id, album.id, "So We Won't Forget", "Khruangbin", false);
  const first = await app.request("/library/album-keys");
  assert.equal(first.status, 200);
  const body = (await first.json()) as {
    albums: [string, string, string | null, string | null, number, number][];
  };
  const row = body.albums.find((entry) => entry[1] === "Mordechai");
  assert.deepEqual(row, [
    "Khruangbin",
    "Mordechai",
    "11111111-2222-3333-4444-555555555555",
    null,
    2,
    1,
  ]);
  const etag = first.headers.get("ETag");
  assert.ok(etag);
  const again = await app.request("/library/album-keys", { headers: { "If-None-Match": etag } });
  assert.equal(again.status, 304);
  // the same albums and counts as paging kind=albums
  const paged: [string, string, string | null, string | null, number, number][] = [];
  for (let page = 1; page < 50; page += 1) {
    const response = await app.request(
      `/library?kind=albums&sort=album&compact=true&page=${page}&pageSize=2`,
    );
    const json = (await response.json()) as {
      hasMore: boolean;
      albums: {
        albumArtist: string | null;
        title: string;
        releaseGroupMbid: string | null;
        mbid: string | null;
        trackCount: number;
        availableTrackCount: number;
      }[];
    };
    for (const album of json.albums) {
      paged.push([
        album.albumArtist ?? "",
        album.title,
        album.releaseGroupMbid,
        album.mbid,
        album.trackCount,
        album.availableTrackCount,
      ]);
    }
    if (!json.hasMore) break;
  }
  const byTitle = (rows: unknown[][]) =>
    [...rows].sort((x, y) => String(x[1]).localeCompare(String(y[1])));
  assert.deepEqual(byTitle(body.albums), byTitle(paged));
  const unsigned = await signedInAs(undefined).route("/", api).request("/library/album-keys");
  assert.equal(unsigned.status, 401);
});
