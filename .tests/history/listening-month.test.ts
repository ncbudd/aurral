import { signedInAs } from "../helpers/honoApp.ts";
import assert from "node:assert/strict";
import { test, beforeAll, afterAll } from "vite-plus/test";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, libraryStore, { api }, playEvents, { userOps }] =
  await setupIsolatedBackend(
    "fork-listening-month",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/libraryMediaStore.ts"),
    () => import("../../backend/routes/api.ts"),
    () => import("../../backend/services/playEventService.ts"),
    () => import("../../backend/db/helpers/index.ts"),
  );

let mine = 0;
let other = 0;

const at = (iso: string) => Date.parse(iso);
const songId = (key: string) => `song:${encodeURIComponent(key)}`;

function play(userId: number, key: string, title: string, artist: string, when: string) {
  playEvents.recordPlayEvent(userId, {
    trackId: songId(key),
    title,
    artist,
    album: "Take Care",
    albumKey: "al1",
    durationMs: 180_000,
    playedAt: at(when),
    source: "subsonic",
  });
}

const month = async (query: string, user: number | null = mine) => {
  const signedIn = user
    ? { id: user, username: "test", role: "user" as const, permissions: {} }
    : undefined;
  return signedInAs(signedIn).route("/", api).request(`/library/listening/month?${query}`);
};
const NY = "timeZone=America/New_York";

type Body = {
  month: string;
  firstMonth: string | null;
  minutes: number;
  plays: number;
  songCount: number;
  artistCount: number;
  songs: { title: string; plays: number; minutes: number; song: { id: string } | null }[];
  artists: { name: string; plays: number; artistId: string | null; coverArt: string | null }[];
};

beforeAll(() => {
  resetDatabase(db);
  mine = Number(userOps.createUser("listener", "x")?.id);
  other = Number(userOps.createUser("somebody", "x")?.id);
  const artist = libraryStore.upsertLibraryArtist({ identityKey: "a1", name: "Drake" });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "al1",
    artistId: artist.id,
    title: "Take Care",
    albumArtist: "Drake",
  });
  for (const [index, title] of ["Headlines", "Take Care"].entries()) {
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `t-${index + 1}`,
      title,
      artistName: "Drake",
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "readonly",
      path: `/library/${index + 1}.flac`,
      available: true,
    });
  }
  // The last evening of November in New York is already December in UTC.
  play(mine, "t-1", "Headlines", "Drake", "2026-12-01T03:00:00Z");
  play(mine, "t-2", "Take Care", "Drake feat. Rihanna", "2026-12-01T06:00:00Z");
  play(mine, "t-2", "Take Care", "Drake feat. Rihanna", "2026-12-05T18:00:00Z");
  play(mine, "t-1", "Headlines", "Drake", "2026-12-06T18:00:00Z");
  play(mine, "gone", "Old Song", "Somebody Else", "2026-12-07T18:00:00Z");
  // ... and the first hours of January in UTC are still December there.
  play(mine, "t-2", "Take Care", "Drake feat. Rihanna", "2027-01-01T04:00:00Z");
  play(other, "t-1", "Headlines", "Drake", "2026-12-08T18:00:00Z");
});

afterAll(() => cleanupIsolatedState(isolatedState));

test("a month holds the listener's own plays, by the listener's own calendar", async () => {
  const response = await month(`month=2026-12&${NY}`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as Body;
  assert.equal(body.month, "2026-12");
  assert.equal(body.firstMonth, "2026-11");
  assert.equal(body.plays, 5);
  assert.equal(body.minutes, 15);
  assert.equal(body.songCount, 3);
  assert.equal(body.artistCount, 2);
  assert.deepEqual(
    body.songs.map(({ title, plays, song }) => [title, plays, song?.id ?? null]),
    [
      ["Take Care", 3, songId("t-2")],
      ["Headlines", 1, songId("t-1")],
      ["Old Song", 1, null],
    ],
  );
  // A guest on the song doesn't make it another artist.
  assert.deepEqual(
    body.artists.map(({ name, plays }) => [name, plays]),
    [
      ["Drake", 4],
      ["Somebody Else", 1],
    ],
  );
  assert.ok(body.artists[0]?.artistId);
  assert.equal(body.artists[1]?.artistId, null);
});

test("another time zone cuts the month there", async () => {
  const body = (await (await month("month=2026-12&timeZone=UTC")).json()) as Body;
  assert.equal(body.plays, 5);
  assert.equal(body.firstMonth, "2026-12");
  assert.equal(body.songs.find(({ title }) => title === "Headlines")?.plays, 2);
});

test("a month without plays, and a listener without any", async () => {
  const empty = (await (await month(`month=2026-03&${NY}`)).json()) as Body;
  assert.deepEqual([empty.plays, empty.minutes, empty.songs], [0, 0, []]);
  const fresh = Number(userOps.createUser("fresh", "x")?.id);
  const none = (await (await month(`month=2026-12&${NY}`, fresh)).json()) as Body;
  assert.equal(none.firstMonth, null);
});

test("bad months and unknown callers are refused", async () => {
  for (const bad of ["month=2026-13", "month=12-2026", "month=2026-1", ""]) {
    assert.equal((await month(`${bad}&${NY}`)).status, 400);
  }
  assert.equal((await month("month=2026-12&timeZone=Nowhere/City")).status, 400);
  assert.equal((await month(`month=2026-12&${NY}`, null)).status, 401);
});
