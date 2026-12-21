const EDITION_WORDS =
  /\b(?:deluxe|edition|remaster(?:ed)?|expanded|anniversary|bonus|special|collector'?s|version|explicit|clean|reissue|mono|stereo)\b/iu;
const SOUNDTRACK_WORDS =
  /\b(?:soundtrack|ost|score|cast recording|music from (?:and inspired by )?the (?:motion picture|film|series|movie))\b/iu;

function plainWords(value: string | null | undefined) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const ANY_LETTER = /\p{L}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;
const DUAL_SCRIPT_SEPARATOR = /(?:\s+[/:|]\s+|\s{2,})/u;
const PAREN_RENDITION = /^(.+?)\s*\(([^()[\]]+)\)$/u;
const SQUARE_RENDITION = /^(.+?)\s*\[([^()[\]]+)\]$/u;
const STRUCTURAL_QUALIFIER =
  /^(?:part|pt\.?|vol\.?|volume|no\.?|op\.?|act|chapter|disc|cd|side|track)\b/iu;

export function hasNonLatinLetter(value: string | null | undefined) {
  return NON_LATIN_LETTER.test(String(value || ""));
}

// Names in different scripts, such as "Кино" and "Kino", cannot be compared,
// so neither contradicts the other.
export function inOtherScript(left: string | null | undefined, right: string | null | undefined) {
  const a = String(left || "");
  const b = String(right || "");
  if (!ANY_LETTER.test(a) || !ANY_LETTER.test(b)) return false;
  return hasNonLatinLetter(a) !== hasNonLatinLetter(b);
}

export function isMixedScript(value: string | null | undefined) {
  const text = String(value || "");
  return LATIN_LETTER.test(text) && NON_LATIN_LETTER.test(text);
}

function pureScript(value: string) {
  const latin = LATIN_LETTER.test(value);
  const nonLatin = NON_LATIN_LETTER.test(value);
  if (latin === nonLatin) return null;
  return latin ? "latin" : "non-latin";
}

function isOppositePureScripts(left: string, right: string) {
  const a = pureScript(left);
  const b = pureScript(right);
  return a !== null && b !== null && a !== b;
}

export function dualScriptRenditions(value: string | null | undefined): string[] {
  const text = String(value || "").trim();
  const bracket = PAREN_RENDITION.exec(text) ?? SQUARE_RENDITION.exec(text);
  if (bracket) {
    const [, rawOuter = "", rawInner = ""] = bracket;
    const outer = rawOuter.trim();
    const inner = rawInner.trim();
    if (!STRUCTURAL_QUALIFIER.test(inner) && isOppositePureScripts(outer, inner)) {
      return [outer, inner];
    }
  }
  const parts = text
    .split(DUAL_SCRIPT_SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);
  const [first = "", second = ""] = parts;
  if (parts.length === 2 && isOppositePureScripts(first, second)) {
    return [first, second];
  }
  return [];
}

// MusicBrainz titles the gap and pregap tracks of a release "[silence]".
export const isSilenceTrack = (title: unknown) => /^\s*\[silence\]\s*$/iu.test(String(title ?? ""));

// MusicBrainz titles a track nobody has named yet "[unknown]", which no
// download source can search for.
export const isUnknownTitle = (title: unknown) => /^\s*\[unknown\]\s*$/iu.test(String(title ?? ""));

const FEATURED_ARTISTS = /\s(?:feat\.?|ft\.?|featuring)\s[\s\S]+/iu;
const PAREN_FEATURED = /\s*[([]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)\]]*[)\]]/giu;
const COLLAB_SPLIT = /\s*[,;]\s*|\s+(?:&|\/|x|×|with)\s+|\s+(?:feat\.?|ft\.?|featuring)\s+/iu;

export function withoutFeaturedArtists(value: string | null | undefined) {
  return String(value || "")
    .replace(FEATURED_ARTISTS, "")
    .trim();
}

// "Splitbreed, Joey Moe", "A & B", "A feat. B", "A x B", and "A with B" name
// multiple performers; the leading performer is the primary artist.
export function primaryArtistCredit(value: string | null | undefined) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  const cleaned = withoutFeaturedArtists(trimmed.replace(PAREN_FEATURED, "")).trim();
  const [first] = cleaned.split(COLLAB_SPLIT);
  return first?.trim() || cleaned || trimmed;
}

// The title that release names keep: "Album (Deluxe Edition)", "Album -
// Single", and "Film: Awesome Mix, Vol. 1: Original Motion Picture
// Soundtrack" lose the edition and soundtrack wording; "Album (Part 2)" does
// not.
export function coreAlbumTitle(value: string | null | undefined) {
  let text = String(value || "").trim();
  while (text) {
    const next = text
      .replace(/\s*[[(]([^\])]*)[\])]/gu, (segment: string, inner: string) =>
        EDITION_WORDS.test(inner) || SOUNDTRACK_WORDS.test(inner) ? " " : segment,
      )
      .replace(/\s+(?:-|–|—)\s+(?:single|ep|album)\s*$/iu, "")
      .replace(/\s+[[(](?:single|ep|album)[)\]]\s*$/iu, "")
      .replace(/(?:\s*:\s+|\s+(?:-|–|—)\s+)([^:–—-]+)$/u, (segment: string, tail: string) =>
        EDITION_WORDS.test(tail) || SOUNDTRACK_WORDS.test(tail) ? "" : segment,
      )
      .replace(/\s+/g, " ")
      .trim();
    if (next === text) break;
    text = next;
  }
  const segments = text.split(/\s*:\s+|\s+(?:-|–|—)\s+/u);
  const kept = segments.filter(
    (segment, index) =>
      index === 0 || !(EDITION_WORDS.test(segment) || SOUNDTRACK_WORDS.test(segment)),
  );
  const core = kept.join(" ").replace(/\s+/g, " ").trim();
  return core || String(value || "").trim();
}

export function normalizeAlbumKey(value: unknown) {
  const raw = String(value || "").trim();
  return raw
    ? coreAlbumTitle(raw)
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

const REMASTER_WORD = /^re-?master(?:ed)?$/u;
const REMASTER_LABEL_WORD =
  /^(?:re-?master(?:ed)?|digital(?:ly)?|version|edition|deluxe|anniversary|\d{4}|\d+(?:st|nd|rd|th))$/u;

// "Song (Remastered 2012)" and "Song - 2011 Remaster" are the song itself; a
// live, demo, or remixed version is not.
export function withoutRemasterLabel(value: string | null | undefined) {
  const title = String(value || "").trim();
  const match =
    title.match(/^(.+?)\s*[([]([^)\]]*)[)\]]$/u) || title.match(/^(.+)\s(?:-|–|—)\s+(.+)$/u);
  if (!match) return title;
  const words = (match[2] ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(Boolean);
  return words.some((word) => REMASTER_WORD.test(word)) &&
    words.every((word) => REMASTER_LABEL_WORD.test(word))
    ? (match[1] ?? "").trim()
    : title;
}

const NUMBER_WORDS = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];
const DISC_FOLDER = new RegExp(
  `^[([]?\\s*(?:cd|disc|disk|lp)\\s*[-_.#]?\\s*(\\d{1,2}|${NUMBER_WORDS.join("|")})(?:\\s*of\\s*\\d+)?(?![\\p{L}\\p{N}])`,
  "iu",
);

const words = (value: string | null | undefined) => plainWords(value).split(" ").filter(Boolean);

// Where a run of words spells the name, spaced or not: "LP 4" spells "LP4".
// Returns the index after the run, or -1.
function spelledAt(labelWords: string[], nameWords: string[], start: number) {
  const name = nameWords.join("");
  let spelled = "";
  for (let end = start; end < labelWords.length && spelled.length < name.length; end += 1) {
    spelled += labelWords[end];
    if (spelled === name) return end + 1;
  }
  return -1;
}

// True when the label holds the name as whole words, spaced or not.
export function labelSpells(label: string | null | undefined, name: string | null | undefined) {
  const nameWords = words(name);
  const labelWords = words(label);
  return (
    nameWords.length > 0 &&
    labelWords.some((_, start) => spelledAt(labelWords, nameWords, start) >= 0)
  );
}

// "LP4 (2010) [Japan]", "LP 4", and "LP1 - Deluxe Edition" name the albums
// LP4 and LP1: the title, then only notes in brackets, years, or formats.
function namesAlbum(folder: string, album: string) {
  const title = words(coreAlbumTitle(album));
  const name = words(coreAlbumTitle(String(folder).replace(/[[({][^\])}]*[\])}]/gu, " ")));
  const end = title.length ? spelledAt(name, title, 0) : -1;
  return end >= 0 && name.slice(end).every(isReleaseNoiseWord);
}

// "CD2", "Disc Two", "LP 2", "CD1 [FLAC]", and "Disc 1 - Dawn to Dusk" hold
// one disc of the release folder above them, unless the folder is named for
// the album, as Ratatat's "LP4" is.
export function discFolderNumber(
  name: string | null | undefined,
  { album = null }: { album?: string | null } = {},
) {
  const text = String(name || "").trim();
  const match = DISC_FOLDER.exec(text);
  if (!match || (album && namesAlbum(text, album))) return null;
  const label = (match[1] ?? "").toLowerCase();
  const disc = NUMBER_WORDS.includes(label) ? NUMBER_WORDS.indexOf(label) + 1 : Number(label);
  return disc > 0 ? disc : null;
}

const RELEASE_NOISE_WORD = new RegExp(
  `^(?:\\d+|\\d+(?:bit|khz|kbps|cd)|cd\\d*|disc\\d*|disk\\d*|lp|ep|${NUMBER_WORDS.join("|")}|flac|mp3|aac|alac|wav|ogg|opus|m4a|ape|wma|vbr|cbr|v0|v2|web|webrip|cdrip|vinyl|lossless|hi|res|hires|va)$`,
  "u",
);

// Years, disc labels, and formats around a release name: "2009 Live",
// "CD 2 - Live", "Live [FLAC]".
export function isReleaseNoiseWord(word: string) {
  return RELEASE_NOISE_WORD.test(word);
}

const OTHER_PRODUCTS = ["discography", ["box set", "boxset"], "bootleg", "tribute"];
const OTHER_ALBUMS = [
  "anthology",
  "greatest hits",
  "best of",
  "complete albums",
  "complete studio albums",
  "complete recordings",
  "complete works",
];

// A release named a discography, box set, bootleg, or tribute, or for an
// album a hits or complete-works collection, is a different product from the
// one requested, unless the request names it too. A version, such as a live
// or karaoke release, is the variant policy's to judge.
export function otherProductMarker(
  name: string | null | undefined,
  requested: (string | null | undefined)[],
  { album = false }: { album?: boolean } = {},
) {
  const label = ` ${plainWords(name)} `;
  const wanted = ` ${requested.map(plainWords).join(" ")} `;
  const named = (text: string, marker: string) => text.includes(` ${marker} `);
  for (const entry of [...OTHER_PRODUCTS, ...(album ? OTHER_ALBUMS : [])]) {
    const family = [entry].flat();
    const marker = family.find((word) => named(label, word));
    if (marker && !family.some((word) => named(wanted, word))) return marker;
  }
  return null;
}

export function isDifferentSeriesInstallment(
  left: string | null | undefined,
  right: string | null | undefined,
) {
  const leftWords = plainWords(coreAlbumTitle(left));
  const rightWords = plainWords(coreAlbumTitle(right));
  if (!leftWords || !rightWords || leftWords === rightWords) return false;
  const leftNumbers = leftWords.match(/\d+/g);
  const rightNumbers = rightWords.match(/\d+/g);
  if (!leftNumbers || !rightNumbers) return false;
  const stripZeros = (num: string) => num.replace(/^0+(?=\d)/, "");
  return (
    leftWords.replace(/\d+/g, "#") === rightWords.replace(/\d+/g, "#") &&
    leftNumbers.map(stripZeros).join(",") !== rightNumbers.map(stripZeros).join(",")
  );
}

// LOCAL PATCH (same-song requests): a trailing qualifier that only decorates
// the title, such as "(Spider-Man: Into the Spider-Verse)", "(From ...)" or
// "- From the Motion Picture ...", is not part of the song's name. One that
// names a version ("(Live)", "(Remix)", "(Radio Edit)", "(Reprise)") is, and
// so is one with a number ("(Part 2)").
const VERSION_MARKER =
  /\b(?:live|remix(?:ed)?|mix|acoustic|demo|instrumental|karaoke|cover|edit|version|reprise|interlude|intro|outro|skit|unplugged|session|extended|acapella|a cappella|orchestral|piano|stripped|dub|sped|slowed|rehearsal|take|mono|stereo|alternate|alt)\b/iu;
const DECORATION_LEAD = /^(?:from|feat\.?|ft\.?|featuring|with|taken from|music from)\b/iu;

// A part, volume or movement names a different song even when spelled out
// or in roman numerals: "(Part II)" is not "(Part I)".
const PART_MARKER = /\b(?:part|pt|vol|volume|movement|mvt|act|chapter)\b|^[ivxlc]+$/iu;

const isDecoration = (inner: string) => {
  const text = inner.trim();
  if (!text) return true;
  if (DECORATION_LEAD.test(text)) return !VERSION_MARKER.test(text.replace(DECORATION_LEAD, ""));
  return !VERSION_MARKER.test(text) && !PART_MARKER.test(text) && !/\d/u.test(text);
};

export function withoutTitleDecoration(value: string | null | undefined) {
  let title = String(value || "").trim();
  for (let pass = 0; pass < 3; pass += 1) {
    const bracketed = /^(.+?)\s*[([]([^()[\]]*)[)\]]\s*$/u.exec(title);
    if (bracketed?.[1] && isDecoration(bracketed[2] ?? "")) {
      title = bracketed[1].trim();
      continue;
    }
    const dashed = /^(.+?)\s+[-–—‐]\s+(.+)$/u.exec(title);
    if (
      dashed?.[1] &&
      dashed[2] &&
      DECORATION_LEAD.test(dashed[2].trim()) &&
      isDecoration(dashed[2])
    ) {
      title = dashed[1].trim();
      continue;
    }
    break;
  }
  return title;
}

function songKey(value: string | null | undefined) {
  return String(
    withoutTitleDecoration(
      withoutRemasterLabel(
        withoutFeaturedArtists(String(value || "").replace(PAREN_FEATURED, "")),
      ) ?? "",
    ),
  )
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function editDistance(left: string, right: string, limit: number) {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      best = Math.min(best, current[j]!);
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return previous[right.length]!;
}

// The numbers a title names, written as digits, roman numerals or words:
// "part ii" and "part i" differ by one letter but are different songs.
const numbering = (key: string) =>
  [
    ...(key.match(/\d+/g) ?? []),
    ...key.split(" ").filter((word) => /^[ivxlc]{1,4}$/u.test(word) || NUMBER_WORDS.includes(word)),
  ].join(" ");

// LOCAL PATCH (redownload loop): two editions spell one song differently,
// such as "Business Stade of Mind" and "Business State Of Mind". Titles agree
// when they are equal after normalising, or differ by one letter (two for long
// titles) while naming the same numbers, so "Part 1" and "Part 2" stay apart.
export function isSameSongTitle(left: string | null | undefined, right: string | null | undefined) {
  const a = songKey(left);
  const b = songKey(right);
  if (!a || !b) return false;
  if (a === b) return true;
  if (numbering(a) !== numbering(b)) return false;
  const shorter = Math.min(a.length, b.length);
  if (shorter < 8) return false;
  return editDistance(a, b, shorter >= 16 ? 2 : 1) <= (shorter >= 16 ? 2 : 1);
}

// LOCAL PATCH (automatic review): the rule that accepted a file waits here
// until its job completes, so the job can say why it was accepted.
const autoApprovals = new Map<string, { rule: string; at: number }>();
const approvalKey = (artist: unknown, title: unknown) =>
  `${songKey(String(artist ?? ""))}\u0000${songKey(String(title ?? ""))}`;

export function noteAutoApproval(artist: unknown, title: unknown, rule: string) {
  if (autoApprovals.size > 500) autoApprovals.clear();
  autoApprovals.set(approvalKey(artist, title), { rule, at: Date.now() });
}

export function takeAutoApproval(artist: unknown, title: unknown) {
  const key = approvalKey(artist, title);
  const note = autoApprovals.get(key);
  autoApprovals.delete(key);
  return note && Date.now() - note.at < 30 * 60_000 ? note.rule : null;
}
