import assert from "node:assert/strict";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";

import { testUser } from "../helpers/userFixtures.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [isolatedState, scanWorker, { libraryScanQueue }, subsonic] = await setupIsolatedBackend(
  "library-scan-turns",
  () => import("../../backend/services/libraryScanWorker.ts"),
  () => import("../../backend/services/jobs/queues.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
);

afterAll(() => cleanupIsolatedState(isolatedState));

test("creating a playlist does not read the whole library again", async () => {
  const playlist = await subsonic.createSubsonicPlaylist(testUser(81, { role: "admin" }), {
    name: "Road Trip",
  });

  assert.ok(playlist);
  assert.equal(scanWorker.getScheduledLibraryScanJobId(), null);
});

test("a running scan knows when new files wait for the next one", () => {
  const jobId = scanWorker.scheduleLibraryScan({ includeReadOnly: false });
  const payload = JSON.parse(String(libraryScanQueue.getJob(jobId)?.payload));
  assert.equal(scanWorker.claimScheduledLibraryScanJob(jobId, payload), true);
  scanWorker.beginLibraryScanJob(jobId, payload);
  assert.equal(scanWorker.filesWaitForNextScan(jobId), false);

  const joined = scanWorker.scheduleLibraryScan({
    includeReadOnly: false,
    changedPaths: [path.resolve("/music/New Artist/New Song.flac")],
  });

  assert.equal(joined, jobId);
  assert.equal(scanWorker.filesWaitForNextScan(jobId), true);
  assert.equal(scanWorker.filesWaitForNextScan(jobId + 1), false);
});

test("the files a scan is reading do not count as waiting", () => {
  const jobId = scanWorker.scheduleLibraryScan({
    includeReadOnly: false,
    changedPaths: [path.resolve("/music/New Artist/First Song.flac")],
  });
  const payload = JSON.parse(String(libraryScanQueue.getJob(jobId)?.payload));
  assert.equal(scanWorker.claimScheduledLibraryScanJob(jobId, payload), true);
  scanWorker.beginLibraryScanJob(jobId, payload);

  assert.equal(scanWorker.filesWaitForNextScan(jobId), false);
});
