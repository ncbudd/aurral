import { createTrackedJob, trackedJob } from "./fixtures.ts";
import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [state, { db }, trackerModule, { denyBlockedJob }] = await setupIsolatedBackend(
  "track-attempt-cap",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/blockedJobReview.ts"),
);

const {
  downloadTracker,
  TRACK_ATTEMPT_LIMIT,
  TRACK_ATTEMPT_WINDOW_MS,
  NEEDS_ATTENTION_REASON,
  trackAttemptKey,
  countTrackAttempts,
  isTrackAttemptCapped,
  clearTrackAttempts,
} = trackerModule;

beforeEach(() => {
  downloadTracker.clearAll();
  resetDatabase(db);
});

afterAll(() => cleanupIsolatedState(state));

const song = { artistName: "Cap Artist", trackName: "Repeated Failure Song" };

test("a song stops after TRACK_ATTEMPT_LIMIT attempts in the window", async () => {
  for (let attempt = 1; attempt < TRACK_ATTEMPT_LIMIT; attempt += 1) {
    const jobId = createTrackedJob(downloadTracker, song, "library");
    downloadTracker.setDownloading(jobId);
    downloadTracker.setFailed(jobId, `Source failure ${attempt}`);
    assert.equal(countTrackAttempts(song), attempt);
    assert.equal(isTrackAttemptCapped(song), false);
  }

  const finalJobId = createTrackedJob(downloadTracker, song, "library");
  downloadTracker.setDownloading(finalJobId);
  downloadTracker.setFailed(finalJobId, "Final failure");

  assert.equal(countTrackAttempts(song), TRACK_ATTEMPT_LIMIT);
  assert.equal(isTrackAttemptCapped(song), true);
  assert.equal(downloadTracker.addJob(song, "library"), null);

  const blockedJobId = createTrackedJob(downloadTracker, song, "library", {
    skipAttemptCap: true,
  });
  const stagingPath = path.join(state.baseDir, "held.flac");
  await fs.mkdir(path.dirname(stagingPath), { recursive: true });
  await fs.writeFile(stagingPath, "held audio");
  downloadTracker.setDownloading(blockedJobId);
  downloadTracker.setBlocked(blockedJobId, "Duration mismatch", stagingPath);

  const denied = await denyBlockedJob(blockedJobId, { reason: "Denied manually" });
  assert.deepEqual(denied, { status: 200, stopped: true });
  const stoppedJob = trackedJob(downloadTracker, blockedJobId);
  assert.equal(stoppedJob.status, "failed");
  assert.ok(stoppedJob.error?.includes(NEEDS_ATTENTION_REASON));

  const staleTrack = { artistName: "Older Window Artist", trackName: "Expired Attempts Song" };
  const staleKey = trackAttemptKey(staleTrack);
  assert.ok(staleKey != null);
  const expiredAt = Date.now() - TRACK_ATTEMPT_WINDOW_MS - 1000;
  for (let attempt = 0; attempt < TRACK_ATTEMPT_LIMIT; attempt += 1) {
    db.prepare(
      "INSERT INTO download_track_attempts (track_key, job_id, outcome, attempted_at) VALUES (?, ?, 'failed', ?)",
    ).run(staleKey, `stale-job-${attempt}`, expiredAt);
  }
  assert.equal(isTrackAttemptCapped(staleTrack), false);
  assert.ok(downloadTracker.addJob(staleTrack, "library") != null);
});

test("a manual re-request with skipAttemptCap still works", () => {
  for (let attempt = 1; attempt <= TRACK_ATTEMPT_LIMIT; attempt += 1) {
    const jobId = createTrackedJob(downloadTracker, song, "library");
    downloadTracker.setDownloading(jobId);
    downloadTracker.setFailed(jobId, `Source failure ${attempt}`);
  }

  assert.equal(isTrackAttemptCapped(song), true);
  assert.equal(downloadTracker.addJob(song, "library"), null);

  const manualJobId = downloadTracker.addJob(song, "library", {
    skipAttemptCap: true,
    cause: { kind: "request", playlistId: null },
  });
  assert.ok(manualJobId != null);
  assert.equal(trackedJob(downloadTracker, manualJobId).status, "pending");
  assert.equal(downloadTracker.getNextPending()?.id, manualJobId);

  clearTrackAttempts(song);
  assert.equal(countTrackAttempts(song), 0);
  assert.equal(isTrackAttemptCapped(song), false);
  assert.ok(downloadTracker.addJob(song, "library") != null);
});
