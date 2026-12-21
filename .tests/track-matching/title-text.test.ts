import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  isSameSongTitle,
  withoutFeaturedArtists,
} from "../../backend/services/trackMatching/titleText.ts";

test("withoutFeaturedArtists keeps the lead artist or title", () => {
  assert.equal(withoutFeaturedArtists("Koyo feat. DRAIN"), "Koyo");
  assert.equal(withoutFeaturedArtists("Song ft Guest & Other"), "Song");
  assert.equal(withoutFeaturedArtists("Featuring Ghosts"), "Featuring Ghosts");
});

test("withoutFeaturedArtists stays fast on long runs of spaces", { timeout: 1_000 }, () => {
  const spaces = " ".repeat(100_000);
  assert.equal(withoutFeaturedArtists(`a${spaces}b`), `a${spaces}b`);
  assert.equal(withoutFeaturedArtists(`a ft${spaces}b`), "a");
});

test("isSameSongTitle keeps spelled-out and roman-numeral parts apart", () => {
  assert.equal(isSameSongTitle("Echoes (Part II)", "Echoes (Part I)"), false);
  assert.equal(isSameSongTitle("Time (Part One)", "Time (Part Two)"), false);
  assert.equal(isSameSongTitle("Suite (Movement II)", "Suite"), false);
  assert.equal(isSameSongTitle("Rocky (II)", "Rocky (III)"), false);
  // plain decoration still matches
  assert.equal(isSameSongTitle("Song (Remastered)", "Song"), true);
  assert.equal(isSameSongTitle("Song (From The Movie)", "Song"), true);
});
