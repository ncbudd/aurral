import { test, afterAll, beforeEach } from "vite-plus/test";
import assert from "node:assert/strict";

import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [isolatedState, slskd] = await setupIsolatedBackend(
  "slskd-bulk-backoff",
  () => import("../../backend/services/slskdOrchestrator.ts"),
);

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

beforeEach(() => {
  slskd.resetSlskdBulkBackoff();
});

test("Soulseek logout pauses bulk dispatch with exponential backoff and recovers on healthy search", () => {
  const t0 = 1_000_000;
  assert.equal(slskd.isSlskdBulkPaused(t0), false);

  slskd.recordSlskdLoggedOut("not logged in", t0);
  assert.equal(slskd.isSlskdBulkPaused(t0 + 1000), true);
  assert.equal(slskd.getSlskdBulkBackoffState(t0).backoffMs, slskd.SLSKD_BULK_BACKOFF_INITIAL_MS);

  // Second logout doubles the backoff up to max
  const t1 = t0 + slskd.SLSKD_BULK_BACKOFF_INITIAL_MS + 1000;
  assert.equal(slskd.isSlskdBulkPaused(t1), false);
  slskd.recordSlskdLoggedOut("still logged out", t1);
  assert.equal(
    slskd.getSlskdBulkBackoffState(t1).backoffMs,
    slskd.SLSKD_BULK_BACKOFF_INITIAL_MS * 2,
  );

  // Healthy search clears the pause and resets backoff
  slskd.recordSlskdHealthy();
  assert.equal(slskd.isSlskdBulkPaused(t1), false);
  assert.equal(slskd.getSlskdBulkBackoffState(t1).backoffMs, 0);
});

test("Sustained stalled queued searches pause bulk dispatch after threshold", () => {
  const t0 = 2_000_000;
  slskd.recordSlskdQueuedStall(t0);
  assert.equal(slskd.isSlskdBulkPaused(t0), false);
  assert.equal(slskd.getSlskdBulkBackoffState(t0).consecutiveStalls, 1);

  slskd.recordSlskdQueuedStall(t0 + 1000);
  assert.equal(slskd.isSlskdBulkPaused(t0 + 1000), true);
  assert.equal(slskd.getSlskdBulkBackoffState(t0 + 1000).consecutiveStalls, 2);

  slskd.recordSlskdHealthy();
  assert.equal(slskd.isSlskdBulkPaused(t0 + 1000), false);
  assert.equal(slskd.getSlskdBulkBackoffState(t0 + 1000).consecutiveStalls, 0);
});

test("several jobs reporting the same logout pause bulk work once, not for the maximum time", () => {
  slskd.recordSlskdHealthy();
  const t0 = 3_000_000;
  for (let job = 0; job < 5; job += 1) slskd.recordSlskdLoggedOut("not logged in", t0 + job * 100);
  assert.equal(slskd.getSlskdBulkBackoffState(t0).backoffMs, slskd.SLSKD_BULK_BACKOFF_INITIAL_MS);
  assert.equal(slskd.isSlskdBulkPaused(t0 + slskd.SLSKD_BULK_BACKOFF_INITIAL_MS + 1), false);
  slskd.recordSlskdHealthy();
});
