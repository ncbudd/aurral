import { createTrackedJob, localDownloadWorker } from "./fixtures.ts";
import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { flowPlaylistConfig },
  { downloadTracker },
  { downloadWorker },
  { reuseTrackForPlaylist },
] = await setupIsolatedBackend(
  "copy-wait",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/downloadJobs/fileReuse.ts"),
);
const worker = localDownloadWorker(downloadWorker);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  downloadTracker.clearAll();
  resetDatabase(db);
  dbOps.updateSettings({
    integrations: { ytdlp: { enabled: false } },
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("a mix song waiting for a copy under way is not picked again and again, and goes on when that copy ends", async () => {
  const song = { artistName: "Artist", trackName: "Same Song" };
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "List", tracks: [song] });
  const flow = flowPlaylistConfig.createFlow({ name: "Energy Mix", size: 1 });
  const sourceId = createTrackedJob(downloadTracker, song, playlist.id);
  downloadTracker.setDownloading(sourceId);
  const mixId = createTrackedJob(downloadTracker, song, flow.id);
  await worker.updateWorkerSettings({ concurrency: 1 });

  let passes = 0;
  const processJob = worker.processJob;
  worker.processJob = function (...args: Parameters<typeof processJob>) {
    if (args[0].id === mixId) passes += 1;
    return processJob.apply(this, args);
  };
  try {
    await worker.start();
    await sleep(1900);
    assert.equal(passes, 1);
    assert.equal(downloadTracker.getJob(mixId)?.status, "pending");

    downloadTracker.setFailed(sourceId, "no source");
    worker.wake(0);
    await sleep(1300); // wake() waits 750 ms
    assert.ok(passes >= 2, "the song goes on as soon as the other copy ended");
    assert.notEqual(
      downloadTracker.getJob(mixId)?.error,
      "Waiting for the copy already downloading",
    );
  } finally {
    worker.processJob = processJob;
    await worker.updateWorkerSettings({ paused: true });
    await worker.waitForIdle();
  }
});

test("a mix song waits for a person's request or a running copy, not for one at the back of a bulk grab", async () => {
  const song = { artistName: "Artist", trackName: "Bulk Song" };
  const flow = flowPlaylistConfig.createFlow({ name: "Energy Mix", size: 1 });
  const deferredBy = async () => {
    const result = await reuseTrackForPlaylist(song, flow.id, {
      targetPlaylistType: flow.id,
      skipHistory: true,
    });
    return "deferred" in result && result.deferred ? result.sourceJobId : null;
  };
  const bulk = downloadTracker.addJob(song, "library", {
    cause: { kind: "missing", playlistId: null },
  });
  assert.ok(bulk);
  assert.equal(await deferredBy(), null);

  downloadTracker.setDownloading(bulk);
  assert.equal(await deferredBy(), bulk);
  downloadTracker.setFailed(bulk, "no source");

  const asked = downloadTracker.addJob(song, "library", {
    cause: { kind: "request", playlistId: null },
  });
  assert.ok(asked);
  await sleep(2); // queued before the mix asks
  assert.equal(await deferredBy(), asked);
});
