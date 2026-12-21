import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { createTrackedJob, trackedJob } from "./fixtures.ts";

const groups = new Map<string, { secondaryTypes: string[] }>();
vi.mock("../../backend/services/providers/metadataProvider.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAlbumByMbid: async (mbid: string) => groups.get(mbid) ?? null,
}));

const [state, { db }, tracks, followUps, { libraryManager }, { downloadTracker }] =
  await setupIsolatedBackend(
    "song-first",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/downloadJobs/trackSearchQueries.ts"),
    () => import("../../backend/services/songFirstAlbum.ts"),
    () => import("../../backend/services/libraryManager.ts"),
    () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  );

beforeEach(() => {
  groups.clear();
  downloadTracker.clearAll();
  resetDatabase(db);
  db.exec("DELETE FROM song_album_followups");
  vi.restoreAllMocks();
});
afterAll(() => cleanupIsolatedState(state));

const track = {
  artistName: "From Autumn to Ashes",
  trackName: "The After Dinner Payback",
  albumName: "The Fiction We Live",
  releaseYear: "2003",
  artistAliases: ["フロム・オータム・トゥ・アッシュズ"],
};

test("a person's song search keeps at most two album-style tiers and keeps the song tiers", () => {
  const full = tracks.buildTrackSearchTiers(track);
  const albumStyle = (name: string) =>
    [
      "base_album",
      "album_without_year",
      "core_album",
      "volume_variant",
      "wildcard_album",
      "alias_album",
      "album_track",
      "album_only",
    ].includes(name);
  assert.ok(full.filter((tier) => albumStyle(tier.name)).length > 2);

  const limited = tracks.limitSongRequestTiers(full, { artistName: track.artistName });
  assert.equal(
    limited.filter((tier) => albumStyle(tier.name)).length,
    tracks.SONG_REQUEST_ALBUM_TIERS,
  );
  assert.ok(limited.some((tier) => tier.name === "primary_track"));
  assert.deepEqual(
    limited.map((tier) => tier.tier),
    limited.map((_, index) => index),
  );
});

test("a katakana alias is not searched for an artist without a CJK name", () => {
  const full = tracks.buildTrackSearchTiers({ ...track, albumName: "" });
  assert.ok(full.some((tier) => tier.name === "alias_track"));
  const latin = tracks.limitSongRequestTiers(full, { artistName: track.artistName });
  assert.ok(!latin.some((tier) => tier.name === "alias_track"));
  const cjk = tracks.limitSongRequestTiers(full, { artistName: "宇多田ヒカル" });
  assert.ok(cjk.some((tier) => tier.name === "alias_track"));
});

test("a Latin alias tier is kept for a Latin artist", () => {
  const full = tracks.buildTrackSearchTiers({
    ...track,
    albumName: "",
    artistAliases: ["FATA"],
  });
  const limited = tracks.limitSongRequestTiers(full, { artistName: track.artistName });
  assert.ok(limited.some((tier) => tier.name === "alias_track"));
});

const request = {
  trackName: "Song",
  artistName: "Artist",
  artistMbid: "artist-1",
  albumMbid: "album-1",
  albumName: "Album",
  releaseMbid: "release-1",
};

test("a song on a studio album remembers its album; the album is requested once after the song, as background work", async () => {
  groups.set("album-1", { secondaryTypes: [] });
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Song" },
    "library",
    {
      requestKind: "track",
      cause: { kind: "request", playlistId: null },
    },
  );
  assert.equal(await followUps.rememberAlbumFollowUp(jobId, request), true);

  const spy = vi
    .spyOn(libraryManager, "requestAlbumFromSearch")
    .mockResolvedValue({ success: true } as never);
  await followUps.queueAlbumAfterSong(jobId);
  assert.equal(spy.mock.calls.length, 1);
  assert.deepEqual(spy.mock.calls[0]![0], {
    albumMbid: "album-1",
    albumName: "Album",
    artistMbid: "artist-1",
    artistName: "Artist",
    releaseMbid: "release-1",
    cause: { kind: "missing", playlistId: null },
  });
  // a second completion does not request it again
  await followUps.queueAlbumAfterSong(jobId);
  assert.equal(spy.mock.calls.length, 1);
});

test("a song on a live album or a compilation stays a single song", async () => {
  groups.set("album-1", { secondaryTypes: ["Live"] });
  assert.equal(await followUps.rememberAlbumFollowUp("job-live", request), false);
  groups.set("album-1", { secondaryTypes: ["Compilation"] });
  assert.equal(await followUps.rememberAlbumFollowUp("job-comp", request), false);
  assert.equal(
    await followUps.rememberAlbumFollowUp("job-unknown", { ...request, albumMbid: "nope" }),
    false,
  );
  assert.equal(
    await followUps.rememberAlbumFollowUp("job-no-album", { ...request, albumMbid: "" }),
    false,
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM song_album_followups").get() as { n: number }).n,
    0,
  );
});

test("a job that was not remembered requests no album, and a failed request does not throw", async () => {
  const spy = vi
    .spyOn(libraryManager, "requestAlbumFromSearch")
    .mockRejectedValue(new Error("down"));
  assert.equal(await followUps.queueAlbumAfterSong("unknown-job"), null);
  assert.equal(spy.mock.calls.length, 0);
  groups.set("album-1", { secondaryTypes: [] });
  await followUps.rememberAlbumFollowUp("job-x", request);
  assert.equal(await followUps.queueAlbumAfterSong("job-x"), null);
  assert.equal(spy.mock.calls.length, 1);
});

test("a person's single song is a direct request, so Usenet is ordered last for it", () => {
  const id = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Song" },
    "library",
    {
      requestKind: "track",
      cause: { kind: "request", playlistId: null },
    },
  );
  assert.equal(downloadTracker.isDirectRequest(trackedJob(downloadTracker, id)), true);
});
