// LOCAL PATCH (another copy): tells whether two files hold the same recording.
//
// Many people on Soulseek share the same rip, and many rips of one CD hold the
// same sound. When a person asks for another copy because a song is censored or
// the wrong version, the next user's file is often that same version again, and
// neither its name nor its length says so. So the sound itself is compared: the
// loudness of every 5 ms, which survives another format, bitrate, or volume,
// while a muted word or another performance changes it.

import { spawn } from "node:child_process";
import { logger, safeLogDiagnostic } from "./logger.ts";

const SAMPLE_RATE = 8000;
const HOP_SAMPLES = 40;
const HOPS_PER_SECOND = SAMPLE_RATE / HOP_SAMPLES;
const STEPS_PER_DB = 2;
const DECODE_TIMEOUT_MS = 90_000;
// Twenty minutes is longer than any song asked for here, and bounds the memory a decode can take.
const MAX_SECONDS = 20 * 60;

const MIN_COMPARED_SECONDS = 20;
const MAX_LENGTH_GAP_SECONDS = 3;
const COARSE_HOPS = 20;
const COARSE_STEP = 4;
const FINE_HOPS = 4;
const SHIFTS = [0, 0.2, 0.4, 0.6, 0.8];
// Fade-ins and fade-outs differ between two copies of one recording.
const EDGE_SECONDS = 5;
const PIECE_HOPS = 40;
const AROUND_HOPS = 200;
const LOUD_RANGE_DB = 25;

// Measured on real songs: copies of one recording in other formats usually
// differ by less than 0.5 dB, and their worst fifth of a second stays below 5
// times what they rarely exceed. A quarter of a second of censoring is nearly
// always 8 to 60 times that, and a live version differs by 3 dB everywhere.
// Another album's mastering can fall on either side, and then counts as another version.
const SAME_USUAL_DB = 0.9;
const SAME_HIGH_DB = 1.6;
const ODD_PIECE_DB = 1.5;
const ODD_PIECE_RATIO = 5;

// One byte for each 5 ms: the level in half decibels.
export type SoundPrint = Uint8Array;

function levelStep(sumOfSquares: number, samples: number) {
  const level = 10 * Math.log10(sumOfSquares / samples + 1);
  return Math.min(255, Math.round(level * STEPS_PER_DB));
}

export function printOfSamples(samples: Int16Array): SoundPrint {
  const print = new Uint8Array(Math.floor(samples.length / HOP_SAMPLES));
  for (let hop = 0; hop < print.length; hop += 1) {
    let sum = 0;
    const start = hop * HOP_SAMPLES;
    for (let index = start; index < start + HOP_SAMPLES; index += 1) {
      const sample = samples[index] ?? 0;
      sum += sample * sample;
    }
    print[hop] = levelStep(sum, HOP_SAMPLES);
  }
  return print;
}

export function readSoundPrint(filePath: string) {
  return new Promise<SoundPrint | null>((resolve) => {
    const child = spawn(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-i",
        filePath,
        "-map",
        "0:a:0?",
        "-t",
        String(MAX_SECONDS),
        "-ac",
        "1",
        "-ar",
        String(SAMPLE_RATE),
        "-f",
        "s16le",
        "-",
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (print: SoundPrint | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(print);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, DECODE_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (error) => {
      logger.warn("replacement", "Could not read a file's sound", {
        reason: safeLogDiagnostic(error),
      });
      finish(null);
    });
    child.on("close", () => {
      const bytes = Buffer.concat(chunks);
      const samples = new Int16Array(Math.floor(bytes.length / 2));
      for (let index = 0; index < samples.length; index += 1) {
        samples[index] = bytes.readInt16LE(index * 2);
      }
      finish(samples.length > 0 ? printOfSamples(samples) : null);
    });
  });
}

// Sums of power, so the level of any stretch is one subtraction.
function powerSums(print: SoundPrint) {
  const sums = new Float64Array(print.length + 1);
  for (const [index, level] of print.entries()) {
    sums[index + 1] = (sums[index] ?? 0) + 10 ** (level / (STEPS_PER_DB * 10));
  }
  return sums;
}

// The level of the stretch that starts at each hop, or a share of a hop later:
// two copies rarely start on the same 5 ms.
function stretchLevels(sums: Float64Array, hops: number, shift = 0) {
  const levels = new Float64Array(Math.max(0, sums.length - hops - 2));
  for (let index = 0; index < levels.length; index += 1) {
    const here = (sums[index + hops] ?? 0) - (sums[index] ?? 0);
    const next = (sums[index + hops + 1] ?? 0) - (sums[index + 1] ?? 0);
    levels[index] = 10 * Math.log10(((1 - shift) * here + shift * next) / hops);
  }
  return levels;
}

// How much the distance between two rows of levels varies, whatever the difference in volume.
function spread(left: Float64Array, right: Float64Array, lag: number, step: number) {
  const to = Math.min(left.length, right.length - lag);
  let count = 0;
  let sum = 0;
  let squares = 0;
  for (let index = Math.max(0, -lag); index < to; index += step) {
    const gap = (left[index] ?? 0) - (right[index + lag] ?? 0);
    count += 1;
    sum += gap;
    squares += gap * gap;
  }
  return count > 0 ? squares / count - (sum / count) ** 2 : Infinity;
}

type Alignment = { left: Float64Array; right: Float64Array; lag: number };

function align(left: SoundPrint, right: SoundPrint): Alignment {
  const [leftSums, rightSums] = [powerSums(left), powerSums(right)];
  const leftCoarse = stretchLevels(leftSums, COARSE_HOPS);
  const rightCoarse = stretchLevels(rightSums, COARSE_HOPS);
  const reach = MAX_LENGTH_GAP_SECONDS * HOPS_PER_SECOND;
  let near = 0;
  let nearSpread = Infinity;
  for (let lag = -reach; lag <= reach; lag += COARSE_STEP) {
    const found = spread(leftCoarse, rightCoarse, lag, COARSE_STEP);
    if (found < nearSpread) [near, nearSpread] = [lag, found];
  }
  const leftFine = stretchLevels(leftSums, FINE_HOPS);
  let best: Alignment = { left: leftFine, right: leftFine, lag: near };
  let bestSpread = Infinity;
  for (const shift of SHIFTS) {
    const rightFine = stretchLevels(rightSums, FINE_HOPS, shift);
    for (let lag = near - COARSE_STEP; lag <= near + COARSE_STEP; lag += 1) {
      const found = spread(leftFine, rightFine, lag, 2);
      if (found >= bestSpread) continue;
      bestSpread = found;
      best = { left: leftFine, right: rightFine, lag };
    }
  }
  return best;
}

const audibleFrom = (levels: Float64Array) =>
  (levels.toSorted()[Math.floor(levels.length * 0.95)] ?? 0) - LOUD_RANGE_DB;

// How far apart both copies are in each fifth of a second, against the
// seconds around it, so another volume or another master does not count.
function pieceDifferences({ left, right, lag }: Alignment) {
  const start = Math.max(0, -lag);
  const length = Math.min(left.length, right.length - lag) - start;
  const sums = new Float64Array(length + 1);
  const squares = new Float64Array(length + 1);
  const heard = new Uint32Array(length + 1);
  const [leftFloor, rightFloor] = [audibleFrom(left), audibleFrom(right)];
  for (let index = 0; index < length; index += 1) {
    const leftLevel = left[start + index] ?? 0;
    const rightLevel = right[start + index + lag] ?? 0;
    // Silence in one copy is often faint noise in another.
    const gap = Math.max(leftLevel, leftFloor) - Math.max(rightLevel, rightFloor);
    sums[index + 1] = (sums[index] ?? 0) + gap;
    squares[index + 1] = (squares[index] ?? 0) + gap * gap;
    const audible = leftLevel >= leftFloor || rightLevel >= rightFloor;
    heard[index + 1] = (heard[index] ?? 0) + Number(audible);
  }
  const over = (row: Float64Array | Uint32Array, from: number, to: number) =>
    (row[to] ?? 0) - (row[from] ?? 0);
  const edge = EDGE_SECONDS * HOPS_PER_SECOND;
  const differences: number[] = [];
  for (let from = edge; from + PIECE_HOPS + edge < length; from += PIECE_HOPS / 2) {
    const to = from + PIECE_HOPS;
    if (over(heard, from, to) < PIECE_HOPS / 2) continue;
    const around = over(sums, from - AROUND_HOPS, from) + over(sums, to, to + AROUND_HOPS);
    const volume = around / (2 * AROUND_HOPS);
    const square = (over(squares, from, to) - 2 * volume * over(sums, from, to)) / PIECE_HOPS;
    differences.push(Math.sqrt(Math.max(0, square + volume * volume)));
  }
  return differences.sort((one, other) => one - other);
}

// True when both prints are the same recording from start to end. One muted or
// replaced word is enough to call them two versions.
export function isSameRecording(left: SoundPrint, right: SoundPrint) {
  const shorter = Math.min(left.length, right.length);
  if (shorter < MIN_COMPARED_SECONDS * HOPS_PER_SECOND) return false;
  if (Math.abs(left.length - right.length) > MAX_LENGTH_GAP_SECONDS * HOPS_PER_SECOND) return false;
  const differences = pieceDifferences(align(left, right));
  const at = (share: number) =>
    differences[Math.floor((differences.length - 1) * share)] ?? Infinity;
  const high = at(0.95);
  if (at(0.5) > SAME_USUAL_DB || high > SAME_HIGH_DB) return false;
  return at(1) <= Math.max(ODD_PIECE_DB, high * ODD_PIECE_RATIO);
}

// The very same sound, as in the same file or a lossless copy of it.
export function isSameSound(left: SoundPrint, right: SoundPrint) {
  return left.length === right.length && left.every((level, index) => level === right[index]);
}
