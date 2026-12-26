import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { createTrackedJob, trackedJob } from "./fixtures.ts";

const releases = new Map<string, { recordingId: string; title: string; trackNumber: number }[]>();
vi.mock("../../backend/services/providers/metadataProvider.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAlbumTracksByAlbumMbid: async (mbid: string) => {
    const tracks = releases.get(mbid);
    if (!tracks) throw new Error("the song database is down");
    return tracks;
  },
}));
const sounds = new Map<string, number>();
vi.mock("../../backend/services/soundPrint.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSoundPrint: async (file: string) => {
    const kind = sounds.get(file);
    return kind === undefined ? null : Uint8Array.of(kind);
  },
  isSameRecording: (left: Uint8Array, right: Uint8Array) => left[0] === right[0],
}));
const usualLength = { seconds: 0 };
vi.mock("../../backend/services/apiClients/deezer.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  searchDeezerTracks: async () =>
    usualLength.seconds > 0
      ? [{ title: "Song", duration: usualLength.seconds, artist: { name: "The Band" } }]
      : [],
}));

const [
  state,
  { db },
  { dbOps },
  store,
  { downloadTracker },
  replacements,
  { finalizeQualityUpgradeFailure, finalizeQualityUpgradeSuccess },
  { processPlaylistOperation },
  { playlistOperationQueue, downloadPipelineQueue, libraryScanQueue, playbackTaskQueue },
  { default: libraryRoutes },
  { resolveDownloadRoot },
  { unmatchedReleaseTracks },
  { resetFlowBlocklistCache },
] = await setupIsolatedBackend(
  "song-replacement",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/songReplacement.ts"),
  () => import("../../backend/services/qualityUpgradeOutcome.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/routes/library/index.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/albumMissingTracks.ts"),
  () => import("../../backend/services/flows/contentBlocklist.ts"),
);

const SONG_ID = `song:${encodeURIComponent("recording:song")}`;
const ALBUM_ID = `album:${encodeURIComponent("release-group:album")}`;
const person = (id: number, addAlbum = true) => testUser(id, { permissions: { addAlbum } });
let user = person(1);
const app = signedInAs(() => user).route("/", libraryRoutes);

beforeEach(() => {
  vi.restoreAllMocks();
  downloadTracker.clearAll();
  resetDatabase(db);
  db.exec("DELETE FROM song_replacements");
  releases.clear();
  sounds.clear();
  usualLength.seconds = 0;
  user = person(1);
  for (const queue of [
    playlistOperationQueue,
    downloadPipelineQueue,
    libraryScanQueue,
    playbackTaskQueue,
  ]) {
    vi.spyOn(queue, "start").mockImplementation(async () => undefined);
    for (const row of queue.list()) queue.cancel(row.id);
  }
  dbOps.updateSettings({
    ...dbOps.getSettings(),
    integrations: { slskd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "key" } },
  });
});
afterAll(() => cleanupIsolatedState(state));

async function librarySong({ source = "aurral", tier = "mp3-320" } = {}) {
  const filePath = path.join(resolveDownloadRoot(), "The Band", "Album", "01 - Song.mp3");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "the old file");
  const artist = store.upsertLibraryArtist({ identityKey: "name:the-band", name: "The Band" });
  const album = store.upsertLibraryAlbum({
    identityKey: "release-group:album",
    releaseGroupMbid: "album",
    artistId: artist.id,
    title: "Album",
    albumArtist: "The Band",
  });
  const track = store.upsertLibraryTrack({
    identityKey: "recording:song",
    mbid: "recording-1",
    title: "Song",
    artistName: "The Band",
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source,
    path: filePath,
    format: "mp3",
    durationMs: 180_000,
  });
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "The Band", trackName: "Song", albumName: "Album", durationMs: 180_000 },
    "library",
  );
  downloadTracker.updateMetadata(jobId, { trackMbid: "recording-1", releaseMbid: "release-1" });
  downloadTracker.setDownloading(jobId);
  downloadTracker.setDone(jobId, filePath, "Album");
  downloadTracker.updateDownloadMetadata(jobId, {
    downloadSource: "slskd",
    remoteUsername: "Old Peer",
    remoteFilename: "Music\\Song.mp3",
  });
  db.prepare("UPDATE download_jobs SET quality_tier = ? WHERE id = ?").run(tier, jobId);
  return { jobId, filePath, track };
}

const post = (body: object) =>
  app.request("/library/songs/replace", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const statusOf = async (id: string) => {
  const response = await app.request(`/library/songs/replace/${id}`);
  return { code: response.status, body: (await response.json()) as Record<string, unknown> };
};

async function ask(reason: string) {
  const response = await post({ songId: SONG_ID, reason });
  assert.equal(response.status, 202);
  const { id } = (await response.json()) as { id: string };
  const [operation] = playlistOperationQueue.list();
  assert.ok(operation?.payload);
  playlistOperationQueue.cancel(operation.id);
  await processPlaylistOperation({ ...operation.payload, kind: "song-replacement" });
  const row = db
    .prepare<[string], { job_id: string }>("SELECT job_id FROM song_replacements WHERE id = ?")
    .get(id);
  assert.ok(row?.job_id);
  return { id, job: trackedJob(downloadTracker, row.job_id) };
}

test("another copy is searched for beside the old file, and never from the same place", async () => {
  const { jobId, filePath } = await librarySong();
  const { id, job } = await ask("other");
  assert.equal(job.upgradeForJobId, jobId);
  assert.equal(job.manualReplacementSearch, true);
  assert.deepEqual(job.deniedRemoteSources, [["slskd", "Old Peer\0Music\\Song.mp3"]]);
  assert.equal(trackedJob(downloadTracker, jobId).finalPath, filePath);
  assert.equal(replacements.isReplacementRequest(job.id), true);
  assert.deepEqual(await statusOf(id), {
    code: 200,
    body: { id, status: "searching", songId: SONG_ID, message: null, newSongId: null },
  });
  downloadTracker.updateDownloadMetadata(job.id, { remoteUsername: "New Peer" });
  assert.equal((await statusOf(id)).body.status, "downloading");
});

test("a second request joins the search that is running, and others cannot read it", async () => {
  await librarySong();
  const { id } = await ask("version");
  const again = await post({ songId: SONG_ID, reason: "censored" });
  assert.equal(again.status, 409);
  const body = (await again.json()) as Record<string, unknown>;
  assert.equal(body.code, "already_searching");
  assert.equal(body.id, id);
  user = person(2);
  assert.equal((await statusOf(id)).code, 404);
});

test("only songs Aurral downloaded can be replaced, by people who may add music", async () => {
  await librarySong({ source: "readonly" });
  const response = await post({ songId: SONG_ID, reason: "other" });
  assert.equal(response.status, 404);
  assert.equal(((await response.json()) as { code: string }).code, "not_replaceable");
  assert.equal((await post({ songId: "song:unknown", reason: "other" })).status, 404);
  assert.equal((await post({ songId: SONG_ID, reason: "bored" })).status, 400);
  user = person(1, false);
  assert.equal((await post({ songId: SONG_ID, reason: "other" })).status, 403);
});

test("the wrong version forgets the release and recording that led to it", async () => {
  await librarySong();
  usualLength.seconds = 240;
  const { job } = await ask("version");
  assert.deepEqual([job.trackMbid, job.releaseMbid, job.durationMs], [null, null, 240_000]);
});

test("a censored song passes over clean versions and prefers explicit ones", async () => {
  await librarySong();
  const { job } = await ask("censored");
  const rules = replacements.replacementListingRules(job);
  assert.ok(rules);
  for (const file of [
    "Album (Clean)\\01 Song.mp3",
    "01 Song [Radio Edit].mp3",
    "Song - Clean Version.mp3",
    "Song (Censored).flac",
  ]) {
    assert.equal(rules.refuses({ file, size: 5 }), true, file);
  }
  for (const file of ["Clean Bandit\\Song.mp3", "Radiohead\\Song.mp3", "Song (Explicit).mp3"]) {
    assert.equal(rules.refuses({ file, size: 5 }), false, file);
  }
  assert.equal(rules.refuses({ file: "Song.mp3", size: "the old file".length }), true);
  assert.equal(rules.prefers({ file: "Song (Explicit).mp3" }), true);
  assert.equal(rules.prefers({ file: "Song.mp3" }), false);
});

test("a better sound never brings a worse file", async () => {
  await librarySong({ tier: "mp3-320" });
  const { job } = await ask("quality");
  const rules = replacements.replacementListingRules(job);
  assert.equal(rules?.refuses({ file: "Song.mp3", size: 5, bitrate: 192 }), true);
  assert.equal(rules?.refuses({ file: "Song.mp3", size: 5, bitrate: 320 }), false);
  assert.equal(rules?.refuses({ file: "Song.flac", size: 5 }), false);
  const checked = await replacements.withReplacementCheck(
    { valid: true, blocked: false, quality: { tier: "mp3-128" } },
    job.id,
    "/nowhere/new.mp3",
  );
  assert.equal(checked.valid, false);
});

test("the person hears that a new file took the old one's place, or that there is none", async () => {
  const { jobId, filePath } = await librarySong();
  const failed = await ask("other");
  await finalizeQualityUpgradeFailure(failed.job, "Nothing found");
  assert.deepEqual((await statusOf(failed.id)).body, {
    id: failed.id,
    status: "failed",
    songId: SONG_ID,
    message: "Nothing found",
    newSongId: null,
  });
  assert.equal(trackedJob(downloadTracker, jobId).finalPath, filePath);

  const found = await ask("other");
  const newPath = path.join(path.dirname(filePath), "01 - Song (2).mp3");
  await writeFile(newPath, "the new file");
  await finalizeQualityUpgradeSuccess(found.job, newPath, null);
  const { body } = await statusOf(found.id);
  assert.equal(body.status, "replaced");
  assert.equal(trackedJob(downloadTracker, jobId).finalPath, filePath);
});

test("the recording a person turned down does not come back, not even as an upgrade", async () => {
  const { jobId, filePath } = await librarySong();
  const candidate = path.join(path.dirname(filePath), "candidate.mp3");
  const check = async (id: string) =>
    (
      await replacements.withReplacementCheck(
        { valid: true, blocked: false, quality: { tier: "mp3-320" } },
        id,
        candidate,
      )
    ).valid;
  sounds.set(filePath, 1).set(candidate, 1);
  const { job } = await ask("censored");
  assert.equal(await check(job.id), false);
  sounds.set(candidate, 2);
  assert.equal(await check(job.id), true);

  await writeFile(candidate, "the uncensored file");
  await finalizeQualityUpgradeSuccess(job, candidate, null);
  const upgradeId = downloadTracker.addReplacementSearchJob(trackedJob(downloadTracker, jobId));
  assert.ok(upgradeId);
  assert.equal(await check(upgradeId), true);
  sounds.set(candidate, 1);
  assert.equal(await check(upgradeId), false);
});

test("a search that was cleared from the queue ends", async () => {
  await librarySong();
  const { id, job } = await ask("other");
  downloadTracker.removeJob(job.id);
  assert.equal((await statusOf(id)).body.status, "failed");
  assert.equal((await post({ songId: SONG_ID, reason: "other" })).status, 202);
});

test("an album lists the songs of its release that are not in the Library", async () => {
  await librarySong();
  const missing = async (albumId = ALBUM_ID) =>
    (await app.request(`/library/albums/missing?albumId=${encodeURIComponent(albumId)}`)).json();
  assert.deepEqual(await missing(), { known: false });
  releases.set("album", [
    { recordingId: "another-recording", title: "Song (Remastered 2011)", trackNumber: 1 },
    { recordingId: "recording-2", title: "Second Song", trackNumber: 2 },
  ]);
  assert.deepEqual(await missing(), {
    known: true,
    complete: false,
    albumMbid: "album",
    albumName: "Album",
    artistMbid: null,
    artistName: "The Band",
    total: 2,
    owned: 1,
    missing: [{ title: "Second Song", trackNumber: 2, discNumber: 1, durationMs: null }],
  });
  assert.deepEqual(await missing("album:unknown"), { known: false });
  assert.deepEqual(await missing("nonsense"), { known: false });
});

test("songs that were removed on purpose are not missing from their album", async () => {
  await librarySong();
  const missing = async () =>
    (await app.request(`/library/albums/missing?albumId=${encodeURIComponent(ALBUM_ID)}`)).json();
  releases.set("album", [
    { recordingId: "another-recording", title: "Song", trackNumber: 1 },
    { recordingId: "recording-2", title: "Second Song", trackNumber: 2 },
    { recordingId: "recording-3", title: "Unwanted Song", trackNumber: 3 },
  ]);
  const list = path.join(state.dataDir, "blocklist.txt");
  await writeFile(list, "track\tThe Band\tUnwanted Song\n");
  process.env.AURRAL_FLOW_BLOCKLIST = list;
  resetFlowBlocklistCache();
  try {
    const some = await missing();
    assert.deepEqual(
      some.missing.map((track: { title: string }) => track.title),
      ["Second Song"],
    );
    assert.deepEqual([some.owned, some.total, some.complete], [1, 2, false]);
    await writeFile(list, "artist\tThe Band\n");
    resetFlowBlocklistCache();
    const none = await missing();
    assert.deepEqual([none.missing, none.total, none.complete], [[], 1, true]);
  } finally {
    delete process.env.AURRAL_FLOW_BLOCKLIST;
    resetFlowBlocklistCache();
  }
});

test("a song that is on the release twice is missing once when one copy is there", () => {
  const release = [
    { recordingId: "a", id: "a", title: "Intro" },
    { recordingId: "b", id: "b", title: "Intro" },
    { recordingId: "c", id: "c", title: "Song" },
  ];
  const left = unmatchedReleaseTracks(release, [
    { mbid: "b", title: "Intro" },
    { mbid: null, title: "Song" },
  ]);
  assert.deepEqual(
    left.map((track) => track.recordingId),
    ["a"],
  );
});
