import { afterEach, beforeEach, test } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  foldBlocklistName,
  isBlockedByList,
  loadFlowBlocklist,
  normalizeBlocklistName,
  parseBlocklist,
  resetFlowBlocklistCache,
} from "../../backend/services/flows/contentBlocklist.ts";
import { FlowTrackSource } from "../../backend/services/flows/flowTrackSource.ts";

const LIST = [
  "# comment",
  "artist\tworship band",
  "artist\tChoir Ünited",
  "album\tcountry singer\tsacred songs",
  "album\tcountry singer\tfr n hymns",
  "",
].join("\n");

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "flow-blocklist-"));
  resetFlowBlocklistCache();
});
afterEach(() => {
  delete process.env.AURRAL_FLOW_BLOCKLIST;
  resetFlowBlocklistCache();
  rmSync(dir, { recursive: true, force: true });
});

test("names normalize like the operator list: lowercase, every other character a space", () => {
  assert.equal(normalizeBlocklistName("Från Hymns!"), "fr n hymns");
  assert.equal(normalizeBlocklistName("  Worship   Band "), "worship band");
});

test("artist rules block every track by that artist, album rules only that album", () => {
  const list = parseBlocklist(LIST);
  assert.equal(
    isBlockedByList({ artistName: "Worship Band", albumName: "Silent Night" }, list),
    true,
  );
  assert.equal(isBlockedByList({ artistName: "Choir Ünited" }, list), true);
  assert.equal(
    isBlockedByList({ artistName: "Country Singer", albumName: "Sacred Songs" }, list),
    true,
  );
  assert.equal(
    isBlockedByList(
      { artistName: "Country Singer", albumName: "Sacred Songs (Deluxe Edition)" },
      list,
    ),
    true,
  );
  assert.equal(
    isBlockedByList({ artistName: "Country Singer", albumName: "Från Hymns" }, list),
    true,
  );
  // other albums by the same artist, and carols by anyone not listed, stay pickable
  assert.equal(
    isBlockedByList({ artistName: "Country Singer", albumName: "Road Songs" }, list),
    false,
  );
  assert.equal(isBlockedByList({ artistName: "Country Singer", albumName: null }, list), false);
  assert.equal(isBlockedByList({ artistName: "Pop Star", albumName: "Christmas" }, list), false);
  // the same album title by someone else is not blocked
  assert.equal(
    isBlockedByList({ artistName: "Someone Else", albumName: "Sacred Songs" }, list),
    false,
  );
});

test("an alias of a listed artist is blocked too", () => {
  const list = parseBlocklist(LIST);
  assert.equal(
    isBlockedByList({ artistName: "WB", artistAliases: ["Worship Band"], albumName: "x" }, list),
    true,
  );
});

test("without AURRAL_FLOW_BLOCKLIST nothing is filtered; a missing file filters nothing", () => {
  assert.equal(loadFlowBlocklist().artists.size, 0);
  process.env.AURRAL_FLOW_BLOCKLIST = join(dir, "missing.txt");
  assert.equal(loadFlowBlocklist().artists.size, 0);
});

test("the list file is read once and re-read when it changes", () => {
  const file = join(dir, "list.txt");
  writeFileSync(file, "artist\tone\n");
  process.env.AURRAL_FLOW_BLOCKLIST = file;
  const t0 = 1_000_000;
  assert.deepEqual([...loadFlowBlocklist(t0).artists], ["one"]);
  writeFileSync(file, "artist\tone\nartist\ttwo\n");
  utimesSync(file, new Date(), new Date(Date.now() + 5000));
  // inside the recheck window the cached list is kept
  assert.equal(loadFlowBlocklist(t0 + 1000).artists.size, 1);
  assert.equal(loadFlowBlocklist(t0 + 61_000).artists.size, 2);
});

test("flow plans skip listed artists and albums and fill the slot with the next candidate", () => {
  const file = join(dir, "list.txt");
  writeFileSync(file, LIST);
  process.env.AURRAL_FLOW_BLOCKLIST = file;
  const source = new FlowTrackSource();
  const entry = (artistName: string, albumName: string) => {
    const track = source._buildTrackEntry({
      artistName,
      trackName: `${artistName} song`,
      albumName,
    });
    assert.ok(track);
    return track;
  };
  const plan = source._assembleFlowPlan({
    candidateMap: {
      newReleases: [entry("Worship Band", "Silent Night"), entry("Pop Star", "Christmas")],
      focus: [entry("Country Singer", "Sacred Songs"), entry("Country Singer", "Road Songs")],
      mix: [],
      discover: [],
      trending: [entry("Indie Act", "Debut")],
    },
    excludeArtistKeys: new Set(),
    targetSize: 3,
    sourceTargets: { newReleases: 1, focus: 1, mix: 0, discover: 0, trending: 1 },
  });
  assert.deepEqual(
    plan.primaryTracks.map((track) => `${track.artistName}/${track.albumName}`),
    ["Pop Star/Christmas", "Country Singer/Road Songs", "Indie Act/Debut"],
  );
});

test("collaborations: a listed artist credited with others is blocked", () => {
  const list = parseBlocklist("artist\tworship band\nartist\tchoir united\n");
  for (const credit of [
    "Worship Band & Pop Star",
    "Pop Star feat. Worship Band",
    "Pop Star ft Worship Band",
    "Pop Star, Worship Band",
    "Pop Star featuring Worship Band",
    "Pop Star with Choir United",
    "Pop Star x Worship Band",
    "Pop Star / Worship Band",
  ]) {
    assert.equal(isBlockedByList({ artistName: credit, trackName: "Song" }, list), true, credit);
  }
  assert.equal(
    isBlockedByList({ artistName: "Pop Star & Friends", trackName: "Song" }, list),
    false,
  );
});

test("track rules block one song; allow lines keep one song even under an artist rule", () => {
  const list = parseBlocklist(
    [
      "artist\tworship band",
      "track\tpop star\tave maria",
      "allow\tworship band\tsleigh ride",
      "allow\tpop star & worship band\tjingle bells",
    ].join("\n"),
  );
  assert.equal(isBlockedByList({ artistName: "Pop Star", trackName: "Ave Maria" }, list), true);
  assert.equal(
    isBlockedByList({ artistName: "Pop Star", trackName: "Ave Maria (Live)" }, list),
    true,
  );
  assert.equal(isBlockedByList({ artistName: "Pop Star", trackName: "Other Song" }, list), false);
  assert.equal(
    isBlockedByList({ artistName: "Worship Band", trackName: "Sleigh Ride" }, list),
    false,
  );
  assert.equal(
    isBlockedByList({ artistName: "Worship Band", trackName: "Sleigh Ride - 2007 Remaster" }, list),
    false,
  );
  assert.equal(isBlockedByList({ artistName: "Worship Band", trackName: "Hymn" }, list), true);
  assert.equal(
    isBlockedByList({ artistName: "Pop Star & Worship Band", trackName: "Jingle Bells" }, list),
    false,
  );
});

test("accented names match whether the list has them folded, spaced or as written", () => {
  const list = parseBlocklist(
    ["artist\tbjork", "artist\tsigur r s", "album\tchoir\tm ssa"].join("\n"),
  );
  assert.equal(foldBlocklistName("Björk"), "bjork");
  assert.equal(isBlockedByList({ artistName: "Björk" }, list), true);
  assert.equal(isBlockedByList({ artistName: "Sigur Rós" }, list), true);
  assert.equal(isBlockedByList({ artistName: "Choir", albumName: "Mässa" }, list), true);
  const written = parseBlocklist("artist\tsigur rós\n");
  assert.equal(isBlockedByList({ artistName: "Sigur Ros" }, written), true);
  assert.equal(isBlockedByList({ artistName: "Sigur Rós" }, written), true);
});

test("real flow entries carry the fields the blocklist reads (aliases, title)", () => {
  const list = parseBlocklist("artist\tworship band\ntrack\tpop star\tave maria\n");
  const source = new FlowTrackSource();
  const aliased = source._buildTrackEntry({
    artistName: "WB",
    trackName: "Song",
    artistAliases: ["Worship Band"],
  });
  assert.ok(aliased);
  assert.equal(isBlockedByList(aliased, list), true);
  const titled = source._buildTrackEntry({ artistName: "Pop Star", trackName: "Ave Maria" });
  assert.ok(titled);
  assert.equal(isBlockedByList(titled, list), true);
});
