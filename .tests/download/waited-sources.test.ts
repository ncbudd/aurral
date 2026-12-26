import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  MAX_QUICK_SWITCHES,
  askSourceAgainLater,
  mayLeaveSource,
  measurePace,
} from "../../backend/services/waitedTransfer.ts";

const candidate = (user: string, file = "Song.flac", decision = "accept") => ({
  raw: { user, file, ...(file.endsWith(".mp3") && { bitrate: 320 }) },
  evaluation: { decision },
});
const waited = (candidates: ReturnType<typeof candidate>[], candidateIndex = 0) => ({
  waitedFor: true,
  candidates,
  candidateIndex,
});
const users = ({ candidates }: { candidates: ReturnType<typeof candidate>[] }) =>
  candidates.map(({ raw }) => raw.user);
const KB = 1024;
const MB = 1024 * KB;

test("only a song somebody waits for leaves its source, and only for a file just as good", () => {
  const two = [candidate("a"), candidate("b")];
  assert.equal(mayLeaveSource(waited(two)), true);
  assert.equal(mayLeaveSource({ ...waited(two), waitedFor: false }), false);
  assert.equal(mayLeaveSource(waited(two, 1)), false);
  assert.equal(mayLeaveSource(waited([candidate("a"), candidate("b", "Song.mp3")])), false);
  assert.equal(
    mayLeaveSource(waited([candidate("a"), candidate("b", "Song.flac", "review")])),
    false,
  );
});

test("a source that is left gets its next turn before any worse file, and is not left twice", () => {
  const start = waited([candidate("a"), candidate("b"), candidate("c", "Song.mp3")]);
  const later = askSourceAgainLater(start);
  assert.deepEqual(users(later), ["a", "b", "a", "c"]);
  assert.equal(mayLeaveSource({ ...later, candidateIndex: 1 }), false);
  assert.equal(mayLeaveSource({ ...later, candidateIndex: 2 }), false);
  assert.deepEqual(users(start), ["a", "b", "c"]);
});

test("sources are switched a few times at most", () => {
  let payload = waited(Array.from({ length: 7 }, (_, index) => candidate(`user${index}`)));
  let switches = 0;
  while (mayLeaveSource(payload)) {
    payload = askSourceAgainLater(payload);
    payload.candidateIndex += 1;
    switches += 1;
  }
  assert.equal(switches, MAX_QUICK_SWITCHES);
});

test("the pace is measured over half a minute and counts only when much is left", () => {
  const at = (seconds: number) => seconds * 1000;
  const transfer = (bytesTransferred: number, size = 30 * MB) => ({ bytesTransferred, size });
  assert.deepEqual(measurePace(null, transfer(0), at(0)), { pace: null, slow: false });
  const { pace } = measurePace(null, transfer(KB), at(0));
  assert.deepEqual(pace, { at: 0, bytes: KB });
  assert.equal(measurePace(pace, transfer(20 * KB), at(29)).slow, false);
  assert.equal(measurePace(pace, transfer(600 * KB), at(30)).slow, true);
  assert.deepEqual(measurePace(pace, transfer(8 * MB), at(30)), {
    pace: { at: at(30), bytes: 8 * MB },
    slow: false,
  });
  assert.equal(measurePace(pace, transfer(1500 * KB, 3 * MB), at(30)).slow, false);
  assert.equal(measurePace(pace, transfer(KB), at(30)).slow, true);
});
