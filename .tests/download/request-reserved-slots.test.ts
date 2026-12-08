import { createTrackedJob } from "./fixtures.ts";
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
  { downloadWorker, REQUEST_RESERVED_SLOTS },
] = await setupIsolatedBackend(
  "request-reserved-slots",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
);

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

test("songs a person asked for start in reserved slots while bulk work holds the normal slots", async () => {
  assert.equal(REQUEST_RESERVED_SLOTS, 3);
  const cause = { kind: "request", playlistId: null } as const;
  const ids = ["One", "Two", "Three", "Four", "Five"].map((name) =>
    createTrackedJob(downloadTracker, { artistName: "Asked", trackName: name }, "library", {
      requestKind: "track",
      cause,
    }),
  );
  await downloadWorker.updateWorkerSettings({ concurrency: 1 });

  await downloadWorker.start();
  await downloadWorker.updateWorkerSettings({ paused: true });
  await downloadWorker.waitForIdle();

  // Up to three of a person's requests run at once past the full normal slots; the rest wait.
  assert.deepEqual(
    ids.map((id) => downloadTracker.getJob(id)?.status),
    ["failed", "failed", "failed", "pending", "pending"],
  );
});

test("an upgrade is not a person's request, and an old or bulk request is not either", () => {
  const cause = { kind: "request", playlistId: null } as const;
  const fresh = createTrackedJob(
    downloadTracker,
    { artistName: "A", trackName: "Fresh" },
    "library",
    { cause },
  );
  assert.equal(downloadTracker.isUserRequest(downloadTracker.getJob(fresh)), true);
  const monitored = createTrackedJob(
    downloadTracker,
    { artistName: "A", trackName: "Auto" },
    "library",
    {
      cause: { kind: "monitoring", playlistId: null },
    },
  );
  assert.equal(downloadTracker.isUserRequest(downloadTracker.getJob(monitored)), false);
  const old = downloadTracker.getJob(fresh)!;
  assert.equal(
    downloadTracker.isUserRequest({ ...old, createdAt: Date.now() - 7 * 3600 * 1000 }),
    false,
  );
  assert.equal(downloadTracker.isUserRequest({ ...old, upgradeForJobId: "x" }), false);
});
