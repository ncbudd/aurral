import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test, vi } from "vite-plus/test";
import { signedInAs } from "../helpers/honoApp.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

process.env.VIBE_URL = "http://mix-engine.test/vibe";

const [isolatedState, { db }, { userOps }, { api }] = await setupIsolatedBackend(
  "mix-song-ids",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/routes/api.ts"),
);

// a real shape: "song:<artist>:<title>", URL-encoded, well past 200 characters
const longId = `song:${encodeURIComponent("Ensemble É ".repeat(12).trim())}:${encodeURIComponent("Suite № 1 ".repeat(12).trim())}`;
let user: NonNullable<ReturnType<typeof userOps.getUserById>>;

beforeAll(() => {
  resetDatabase(db);
  const created = userOps.getUserById(userOps.createUser("listener", "hash")!.id);
  assert.ok(created);
  user = created;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const captureEngineCalls = () => {
  const calls: { url: URL; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({
      url: new URL(url),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
    });
    return Response.json({ ok: true });
  });
  return calls;
};

const post = (path: string, body: unknown) =>
  signedInAs(user)
    .route("/", api)
    .request(`/library${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

test("song ids longer than 200 characters reach the mix engine whole", async () => {
  assert.ok(longId.length > 200 && longId.length < 1000);
  const calls = captureEngineCalls();

  const feedback = await post("/mix/feedback", { song: longId, context: "radio", event: "like" });
  const hide = await post("/vibe/feedback", { song: longId, context: "jazz", action: "hide" });
  const start = await post("/mix/start", { context: { kind: "song_radio", seed_ids: [longId] } });
  const next = await post("/mix/next", { played_ids: [longId], queue_ids: [longId] });
  const why = await signedInAs(user)
    .route("/", api)
    .request(`/library/mix/why?${new URLSearchParams({ song: longId, context: "radio" })}`);

  assert.deepEqual(
    [feedback, hide, start, next, why].map((r) => r.status),
    [200, 200, 200, 200, 200],
  );
  assert.equal(calls[0]?.body.song, longId);
  assert.equal(calls[1]?.body.song, longId);
  assert.deepEqual((calls[2]?.body.context as { seed_ids: string[] }).seed_ids, [longId]);
  assert.deepEqual(calls[3]?.body.played_ids, [longId]);
  assert.deepEqual(calls[3]?.body.queue_ids, [longId]);
  assert.equal(calls[4]?.url.searchParams.get("song"), longId);
});

test("song ids are still bounded, and typed text keeps its 200 character limit", async () => {
  const calls = captureEngineCalls();

  await post("/mix/feedback", {
    song: `song:${"x".repeat(5000)}`,
    context: "y".repeat(5000),
    event: "like",
  });

  assert.equal((calls[0]?.body.song as string).length, 1000);
  assert.equal((calls[0]?.body.context as string).length, 200);
});
