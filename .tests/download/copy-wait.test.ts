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
] = await setupIsolatedBackend(
  "copy-wait",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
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
