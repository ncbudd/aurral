import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { isSameRecording, isSameSound, printOfSamples } from "../../backend/services/soundPrint.ts";

const RATE = 8000;
const SECONDS = 60;

function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

// Noise whose loudness changes every tenth of a second, as beats and words do.
function song(seed: number) {
  const loudness = randomFrom(seed);
  const noise = randomFrom(seed + 1);
  const samples = new Float64Array(RATE * SECONDS);
  let level = 0;
  for (let index = 0; index < samples.length; index += 1) {
    if (index % (RATE / 10) === 0) level = 1000 + loudness() * 9000;
    samples[index] = (noise() * 2 - 1) * level;
  }
  return samples;
}

const print = (samples: Float64Array) => printOfSamples(Int16Array.from(samples));

// What another encoder makes of it: a later start, another volume, and a little noise.
function copyOf(samples: Float64Array, { late = 0.0513, volume = 0.6 } = {}) {
  const noise = randomFrom(99);
  const lead = Math.round(late * RATE);
  const copy = new Float64Array(samples.length + lead);
  for (const [index, sample] of samples.entries()) {
    copy[index + lead] = sample * volume + (noise() * 2 - 1) * 20;
  }
  return copy;
}

function changed(samples: Float64Array, from: number, seconds: number, change: "mute" | "reverse") {
  const copy = samples.slice();
  const piece = copy.subarray(from * RATE, (from + seconds) * RATE);
  if (change === "mute") piece.fill(0);
  else piece.reverse();
  return copy;
}

test("a copy with another volume, start, and encoder is the same recording", () => {
  const original = song(7);
  assert.equal(isSameRecording(print(original), print(original)), true);
  assert.equal(isSameRecording(print(original), print(copyOf(original))), true);
  assert.equal(isSameRecording(print(copyOf(original)), print(original)), true);
});

test("one muted or reversed word makes it another version", () => {
  const original = song(7);
  for (const change of ["mute", "reverse"] as const) {
    const censored = changed(original, 30, 0.4, change);
    assert.equal(isSameRecording(print(original), print(censored)), false);
    assert.equal(isSameRecording(print(copyOf(censored)), print(original)), false);
    assert.equal(isSameRecording(print(censored), print(copyOf(censored))), true);
  }
});

test("another performance, another length, or a clip is not the same recording", () => {
  const original = song(7);
  assert.equal(isSameRecording(print(original), print(song(8))), false);
  assert.equal(
    isSameRecording(print(original), print(original.subarray(0, RATE * (SECONDS - 5)))),
    false,
  );
  const clip = original.subarray(0, RATE * 10);
  assert.equal(isSameRecording(print(clip), print(clip)), false);
});

test("the very same sound is told from a copy of the recording", () => {
  const original = song(7);
  assert.equal(isSameSound(print(original), print(original)), true);
  assert.equal(isSameSound(print(original), print(copyOf(original))), false);
});
