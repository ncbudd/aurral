import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [state, { fetchNzbOnce, forgetIndexerGrabs, nzbCacheKey, NZB_REUSE_MS }] =
  await setupIsolatedBackend(
    "indexer-nzb-fetch-once",
    () => import("../../backend/services/indexerGrabGuard.ts"),
  );

afterAll(async () => {
  await cleanupIsolatedState(state);
});

const URL_A = "https://indexer.example/api?t=get&id=abc123&apikey=first-key";
const URL_A_OTHER_KEY = "https://indexer.example/api?t=get&id=abc123&apikey=second-key";

function countingFetch() {
  const fetch = vi.fn(async () => Buffer.from("<nzb/>"));
  return fetch;
}

beforeEach(() => {
  forgetIndexerGrabs();
});

afterEach(() => {
  vi.useRealTimers();
});

test("two jobs wanting the same NZB at once fetch it from the indexer once", async () => {
  const fetch = countingFetch();
  const key = nzbCacheKey(URL_A, "guid-1");
  const [first, second] = await Promise.all([fetchNzbOnce(key, fetch), fetchNzbOnce(key, fetch)]);
  assert.equal(fetch.mock.calls.length, 1);
  assert.equal(first.toString(), second.toString());
});

test("re-requesting an album, retrying soon after a grab, and upgrading it fetch the NZB once", async () => {
  vi.useFakeTimers();
  const fetch = countingFetch();
  const key = nzbCacheKey(URL_A, "guid-1");
  await fetchNzbOnce(key, fetch); // first grab
  vi.advanceTimersByTime(60 * 1000);
  await fetchNzbOnce(key, fetch); // album requested again
  vi.advanceTimersByTime(10 * 60 * 1000);
  await fetchNzbOnce(key, fetch); // retry after a failed import
  vi.advanceTimersByTime(60 * 60 * 1000);
  await fetchNzbOnce(key, fetch); // quality upgrade picks the same release
  assert.equal(fetch.mock.calls.length, 1);
});

test("the same release reached with another API key still counts as one NZB", async () => {
  const fetch = countingFetch();
  await fetchNzbOnce(nzbCacheKey(URL_A), fetch);
  await fetchNzbOnce(nzbCacheKey(URL_A_OTHER_KEY), fetch);
  assert.equal(fetch.mock.calls.length, 1);
});

test("after the reuse window the NZB is fetched again", async () => {
  vi.useFakeTimers();
  const fetch = countingFetch();
  const key = nzbCacheKey(URL_A, "guid-1");
  await fetchNzbOnce(key, fetch);
  vi.advanceTimersByTime(NZB_REUSE_MS + 1);
  await fetchNzbOnce(key, fetch);
  assert.equal(fetch.mock.calls.length, 2);
});

test("a failed fetch is not kept, so the next try reaches the indexer", async () => {
  const key = nzbCacheKey(URL_A, "guid-1");
  const failing = vi.fn(async (): Promise<Buffer> => {
    throw new Error("indexer timeout");
  });
  await assert.rejects(fetchNzbOnce(key, failing));
  const fetch = countingFetch();
  await fetchNzbOnce(key, fetch);
  assert.equal(fetch.mock.calls.length, 1);
});
