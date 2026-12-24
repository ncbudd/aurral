import { createTrackedJob, trackedJob } from "./fixtures.ts";
import { test, beforeEach, afterEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps },
  trackerModule,
  { DENIED_CANDIDATE_LIMIT, autoResolveBlockedJob, autoResolveBlockedJobs, hasApprovalFollowUps },
  { logger },
] = await setupIsolatedBackend(
  "auto-review",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/blockedJobReview.ts"),
  () => import("../../backend/services/logger.ts"),
);

const { downloadTracker, NEEDS_ATTENTION_REASON } = trackerModule;
let sequence = 0;

async function writeTaggedMp3(
  filePath: string,
  {
    title = "Correct Track",
    artist = "Artist Name",
    seconds = 60,
  }: { title?: string; artist?: string; seconds?: number } = {},
) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const generated = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc",
      "-t",
      String(seconds),
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      "-metadata",
      `title=${title}`,
      "-metadata",
      `artist=${artist}`,
      filePath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(generated.status, 0, generated.stderr);
}

const exists = async (target: string | null | undefined) =>
  Boolean(target && (await fs.stat(target).catch(() => null)));

async function drainApprovalFollowUps() {
  while (hasApprovalFollowUps()) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  downloadTracker.clearAll();
  resetDatabase(db);
  dbOps.updateSettings({ playlistWorker: { reviewMode: "auto" } });
});

afterEach(async () => {
  await drainApprovalFollowUps();
});

afterAll(async () => {
  await drainApprovalFollowUps();
  await cleanupIsolatedState(state);
});

test("with reviewMode auto, a verified held file is imported", async () => {
  assert.equal(dbOps.getSettings().playlistWorker.reviewMode, "auto");
  const stagingPath = path.join(state.baseDir, `held-${++sequence}`, "Correct Track.mp3");
  await writeTaggedMp3(stagingPath, {
    title: "Correct Track",
    artist: "Artist Name",
    seconds: 60,
  });

  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      durationMs: 60_000,
      trackNumber: 1,
    },
    "library",
  );
  downloadTracker.setDownloading(jobId);
  downloadTracker.setBlocked(jobId, "Needs verification", stagingPath);

  const review = await autoResolveBlockedJob(jobId);
  await drainApprovalFollowUps();

  assert.equal(review?.outcome, "approve");
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "done");
  assert.ok(job.finalPath);
  assert.equal(await exists(job.finalPath), true);
  assert.equal(await exists(stagingPath), false);
});

test("with reviewMode auto, a contradicting held file is denied and searched again", async () => {
  const stagingPath = path.join(state.baseDir, `held-${++sequence}`, "Wrong Track.mp3");
  await writeTaggedMp3(stagingPath, {
    title: "Completely Different Song",
    artist: "Other Artist",
    seconds: 60,
  });

  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      durationMs: 60_000,
      trackNumber: 1,
    },
    "library",
  );
  downloadTracker.setDownloading(jobId);
  downloadTracker.setBlocked(jobId, "Identity conflicts", stagingPath);

  const review = await autoResolveBlockedJob(jobId);

  assert.equal(review?.outcome, "deny");
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "pending");
  assert.ok(job.error?.startsWith("Denied automatically:"));
  assert.equal(await exists(stagingPath), false);
});

test("with reviewMode auto, a job stops as needs attention after DENIED_CANDIDATE_LIMIT denials", async () => {
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      durationMs: 60_000,
      trackNumber: 1,
    },
    "library",
  );

  for (let attempt = 1; attempt <= DENIED_CANDIDATE_LIMIT; attempt += 1) {
    const stagingPath = path.join(state.baseDir, `held-${++sequence}`, `candidate-${attempt}.mp3`);
    await writeTaggedMp3(stagingPath, {
      title: `Other Song ${attempt}`,
      artist: "Different Artist",
      seconds: 60,
    });

    downloadTracker.setDownloading(jobId);
    downloadTracker.setBlocked(jobId, "Identity conflicts", stagingPath);

    const review = await autoResolveBlockedJob(jobId);
    assert.equal(review?.outcome, "deny");
    assert.equal(await exists(stagingPath), false);

    const job = trackedJob(downloadTracker, jobId);
    if (attempt < DENIED_CANDIDATE_LIMIT) {
      assert.equal(job.status, "pending");
    } else {
      assert.equal(job.status, "failed");
      assert.ok(job.error?.includes(NEEDS_ATTENTION_REASON));
    }
  }
});

test("a song whose review throws does not keep the songs after it waiting", async () => {
  const ids = ["One", "Two"].map((trackName) => {
    const id = createTrackedJob(
      downloadTracker,
      { artistName: "Artist Name", trackName },
      "library",
    );
    downloadTracker.setDownloading(id);
    downloadTracker.setBlocked(
      id,
      "Needs verification",
      path.join(state.baseDir, "gone", `${trackName}.mp3`),
    );
    return id;
  });
  let thrown = 0;
  vi.spyOn(logger, "info").mockImplementation((_scope, message) => {
    if (thrown === 0 && String(message).startsWith("Automatic review")) {
      thrown += 1;
      throw new Error("cannot move the file");
    }
  });
  assert.equal(await autoResolveBlockedJobs(), 1);
  assert.equal(thrown, 1);
  assert.equal(ids.filter((id) => trackedJob(downloadTracker, id).status === "blocked").length, 1);
});
