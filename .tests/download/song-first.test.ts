import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { createTrackedJob, trackedJob } from "./fixtures.ts";

const groups = new Map<string, { secondaryTypes: string[] }>();
const songDatabaseDown = { value: false };
vi.mock("../../backend/services/providers/metadataProvider.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAlbumByMbid: async (mbid: string) => {
    if (songDatabaseDown.value) throw Object.assign(new Error("busy"), { statusCode: 503 });
    return groups.get(mbid) ?? null;
  },
}));

const [
  state,
  { db },
  tracks,
  followUps,
  { libraryManager },
  { downloadTracker },
  { requestLibraryTrack },
  acquisition,
] = await setupIsolatedBackend(
  "song-first",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadJobs/trackSearchQueries.ts"),
  () => import("../../backend/services/songFirstAlbum.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/libraryTrackRequests.ts"),
  () => import("../../backend/services/library/acquisition.ts"),
);

beforeEach(() => {
  groups.clear();
  songDatabaseDown.value = false;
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
    followsSongRequest: true,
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

test("the album of a requested song may list a new artist, whoever asked; a plain album request without the right may not", async () => {
  const added: string[] = [];
  const deps = {
    getArtist: () => null,
    addArtist: async (mbid: string) => {
      added.push(mbid);
      return { id: "7", artistName: "Artist", mbid } as never;
    },
    addAlbum: async () => ({ id: "9", albumName: "Album", jobIds: [], status: "queued" }) as never,
  };
  const album = {
    albumMbid: "album-1",
    albumName: "Album",
    artistMbid: "artist-1",
    artistName: "Artist",
  };
  await assert.rejects(
    () => acquisition.requestAlbumFromSearch(album, deps),
    /Permission required: addArtist/,
  );
  assert.deepEqual(added, []);
  const result = await acquisition.requestAlbumFromSearch(
    { ...album, followsSongRequest: true },
    deps,
  );
  assert.equal(result.createdArtist, true);
  assert.deepEqual(added, ["artist-1"]);
});

test("an album that fails because the song database is down is asked for again; a refused one is not", async () => {
  groups.set("album-1", { secondaryTypes: [] });
  await followUps.rememberAlbumFollowUp("job-down", request);
  await followUps.rememberAlbumFollowUp("job-conflict", request);
  vi.useFakeTimers();
  try {
    const spy = vi
      .spyOn(libraryManager, "requestAlbumFromSearch")
      .mockRejectedValueOnce(Object.assign(new Error("down"), { statusCode: 503 }))
      .mockResolvedValue({ success: true } as never);
    await followUps.queueAlbumAfterSong("job-down");
    assert.equal(spy.mock.calls.length, 1);
    await vi.advanceTimersByTimeAsync(followUps.FOLLOW_UP_RETRY_MS[0]!);
    assert.equal(spy.mock.calls.length, 2);
    await vi.advanceTimersByTimeAsync(followUps.FOLLOW_UP_KEEP_MS);
    assert.equal(spy.mock.calls.length, 2);

    spy.mockRejectedValue(Object.assign(new Error("conflict"), { statusCode: 409 }));
    await followUps.queueAlbumAfterSong("job-conflict");
    await vi.advanceTimersByTimeAsync(followUps.FOLLOW_UP_KEEP_MS);
    assert.equal(spy.mock.calls.length, 3);
  } finally {
    vi.useRealTimers();
  }
});

test("a song that something else queued first still brings its album when a person asks for it", async () => {
  groups.set("album-1", { secondaryTypes: [] });
  const jobId = createTrackedJob(downloadTracker, request, "library", {
    requestKind: "track",
    cause: { kind: "monitoring", playlistId: null },
  });
  const result = await requestLibraryTrack(request);
  assert.ok("alreadyQueued" in result && result.jobId === jobId, JSON.stringify(result));
  const spy = vi
    .spyOn(libraryManager, "requestAlbumFromSearch")
    .mockResolvedValue({ success: true } as never);
  await followUps.queueAlbumAfterSong(jobId);
  assert.equal(spy.mock.calls.length, 1);
});

test("a song that is in already gets its album at once", async () => {
  groups.set("album-1", { secondaryTypes: [] });
  const spy = vi
    .spyOn(libraryManager, "requestAlbumFromSearch")
    .mockResolvedValue({ success: true } as never);
  const jobId = createTrackedJob(downloadTracker, request, "library", {
    requestKind: "track",
    cause: { kind: "request", playlistId: null },
  });
  await followUps.followSongWithAlbum(jobId, request);
  assert.equal(spy.mock.calls.length, 0);
  vi.spyOn(downloadTracker, "getJob").mockReturnValue({ status: "done" } as never);
  await followUps.followSongWithAlbum(jobId, request);
  await new Promise((resolve) => setTimeout(resolve, 20)); // it goes on in the background
  assert.equal(spy.mock.calls.length, 1);
});

test("a song asked for while the song database is busy still brings its album later, but not a live album", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    songDatabaseDown.value = true;
    assert.equal(await followUps.rememberAlbumFollowUp("job-busy", request), true);
    const live = { ...request, albumMbid: "album-live" };
    assert.equal(await followUps.rememberAlbumFollowUp("job-live", live), true);
    const spy = vi
      .spyOn(libraryManager, "requestAlbumFromSearch")
      .mockResolvedValue({ success: true } as never);
    await followUps.queueAlbumAfterSong("job-busy");
    assert.equal(spy.mock.calls.length, 0);

    songDatabaseDown.value = false;
    groups.set("album-1", { secondaryTypes: [] });
    await vi.advanceTimersByTimeAsync(followUps.FOLLOW_UP_RETRY_MS[0]!);
    assert.equal(spy.mock.calls.length, 1);

    groups.set("album-live", { secondaryTypes: ["Live"] });
    assert.equal(await followUps.queueAlbumAfterSong("job-live"), null);
    assert.equal(spy.mock.calls.length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test("an album waiting for another try is asked for after a restart, once, and only when its song is in", async () => {
  groups.set("album-1", { secondaryTypes: [] });
  await followUps.rememberAlbumFollowUp("job-in", request);
  await followUps.rememberAlbumFollowUp("job-coming", request);
  vi.spyOn(downloadTracker, "getJob").mockImplementation(
    (id) => ({ status: id === "job-in" ? "done" : "pending" }) as never,
  );
  const waiting = () =>
    (
      db.prepare("SELECT job_id FROM song_album_followups ORDER BY job_id").all() as {
        job_id: string;
      }[]
    ).map((row) => row.job_id);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const spy = vi
      .spyOn(libraryManager, "requestAlbumFromSearch")
      .mockRejectedValueOnce(Object.assign(new Error("down"), { statusCode: 503 }))
      .mockResolvedValue({ success: true } as never);
    await followUps.queueAlbumAfterSong("job-in");
    assert.equal(spy.mock.calls.length, 1);
    assert.deepEqual(waiting(), ["job-coming", "job-in"]);

    // the restart: the old process and its timer are gone, the row is still there
    await followUps.resumeAlbumFollowUps();
    assert.equal(spy.mock.calls.length, 2);
    assert.deepEqual(waiting(), ["job-coming"]);

    // a timer that did survive finds nothing left to do
    await vi.advanceTimersByTimeAsync(followUps.FOLLOW_UP_RETRY_MS[0]!);
    assert.equal(spy.mock.calls.length, 2);
  } finally {
    vi.useRealTimers();
  }
});

test("an album is not asked for again after its last try", async () => {
  groups.set("album-1", { secondaryTypes: [] });
  await followUps.rememberAlbumFollowUp("job-last", request);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const spy = vi
      .spyOn(libraryManager, "requestAlbumFromSearch")
      .mockRejectedValue(Object.assign(new Error("down"), { statusCode: 503 }));
    await followUps.queueAlbumAfterSong("job-last");
    for (const ms of followUps.FOLLOW_UP_RETRY_MS) await vi.advanceTimersByTimeAsync(ms);
    assert.equal(spy.mock.calls.length, 1 + followUps.FOLLOW_UP_RETRY_MS.length);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM song_album_followups").get() as { n: number }).n,
      0,
    );
  } finally {
    vi.useRealTimers();
  }
});
