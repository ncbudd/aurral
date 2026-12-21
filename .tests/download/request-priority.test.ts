import { createTrackedJob, trackedJob } from "./fixtures.ts";
import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [state, { db }, trackerModule] = await setupIsolatedBackend(
  "request-priority",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
);

const { downloadTracker, DIRECT_REQUEST_MAX_GROUP } = trackerModule;

beforeEach(() => {
  downloadTracker.prioritizedPlaylists.clear();
  downloadTracker.clearAll();
  resetDatabase(db);
});

afterAll(() => cleanupIsolatedState(state));

test("a direct user request is picked before bulk jobs", () => {
  const missingBulkId = createTrackedJob(
    downloadTracker,
    { artistName: "Bulk Artist", trackName: "Missing Track" },
    "library",
    { cause: { kind: "missing", playlistId: null } },
  );
  const albumBulkId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Bulk Artist",
      trackName: "Album Track",
      albumMbid: "album-mbid-1",
      requestGroupId: "album-group",
    },
    "library",
    { requestKind: "album", cause: { kind: "request", playlistId: null } },
  );

  const largeGroupIds: string[] = [];
  for (let index = 0; index <= DIRECT_REQUEST_MAX_GROUP; index += 1) {
    largeGroupIds.push(
      createTrackedJob(
        downloadTracker,
        {
          artistName: "Bulk Artist",
          trackName: `Batch Song ${index + 1}`,
          requestGroupId: "large-batch-group",
        },
        "library",
        { requestKind: "track", cause: { kind: "request", playlistId: null } },
      ),
    );
  }

  const directRequestId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Requested Artist",
      trackName: "Direct Song",
      requestGroupId: "direct-group",
    },
    "library",
    { requestKind: "track", cause: { kind: "request", playlistId: null } },
  );

  assert.equal(downloadTracker.isDirectRequest(trackedJob(downloadTracker, missingBulkId)), false);
  assert.equal(downloadTracker.isDirectRequest(trackedJob(downloadTracker, albumBulkId)), false);
  assert.equal(
    downloadTracker.isDirectRequest(trackedJob(downloadTracker, largeGroupIds[0]!)),
    false,
  );
  assert.equal(downloadTracker.isDirectRequest(trackedJob(downloadTracker, directRequestId)), true);

  assert.equal(downloadTracker.getNextPending()?.id, directRequestId);
});

test("a prioritized playlist is picked before both direct user requests and bulk jobs", () => {
  const bulkJobId = createTrackedJob(
    downloadTracker,
    { artistName: "Bulk Artist", trackName: "Background Song" },
    "library",
    { cause: { kind: "missing", playlistId: null } },
  );
  const playlistJob1 = createTrackedJob(
    downloadTracker,
    { artistName: "Playlist Artist", trackName: "Mix Track 1" },
    "static-play-now",
  );
  const playlistJob2 = createTrackedJob(
    downloadTracker,
    { artistName: "Playlist Artist", trackName: "Mix Track 2" },
    "static-play-now",
  );
  const directRequestId = createTrackedJob(
    downloadTracker,
    { artistName: "Requested Artist", trackName: "Direct Song" },
    "library",
    { requestKind: "track", cause: { kind: "request", playlistId: null } },
  );

  assert.equal(downloadTracker.getNextPending()?.id, directRequestId);

  const pendingInPlaylist = downloadTracker.prioritizePlaylist("static-play-now");
  assert.equal(pendingInPlaylist, 2);

  assert.equal(downloadTracker.getNextPending()?.id, playlistJob1);
  downloadTracker.setDownloading(playlistJob1);

  assert.equal(downloadTracker.getNextPending()?.id, playlistJob2);
  downloadTracker.setDownloading(playlistJob2);

  assert.equal(downloadTracker.getNextPending()?.id, directRequestId);
  downloadTracker.setDownloading(directRequestId);

  assert.equal(downloadTracker.getNextPending()?.id, bulkJobId);
});
