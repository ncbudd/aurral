import assert from "node:assert/strict";
import { afterAll, beforeAll, beforeEach, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { dbOps }, unified, { clearDeezerCaches }, home, context, requests] =
  await setupIsolatedBackend(
    "song-home",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/unifiedSearchService.ts"),
    () => import("../../backend/services/apiClients/deezer.ts"),
    () => import("../../backend/services/songHome.ts"),
    () => import("../../backend/services/downloadJobs/trackSearchContext.ts"),
    () => import("../../backend/services/requestContext.ts"),
  );

type Track = { recordingId: string; title: string; durationMs?: number | null };
type Album = {
  id: string;
  title: string;
  type?: string;
  secondaryTypes?: string[];
  releaseDate?: string;
  tracks: Track[];
  status?: string;
};
type DeezerEntry = {
  artist: string;
  title: string;
  title_short?: string;
  duration: number;
  rank?: number;
};
// Searched as a person's request, which does not wait its turn behind background work.
const searchUnified = (query: string) =>
  requests.runInRequestContext(() => unified.searchUnified(query));
const ARTIST = "0a1b2c3d-0000-4000-8000-000000000001";

let server: { url: string; close: () => Promise<void> };
let answers: Record<string, unknown> = {};
let albums: Record<string, Album> = {};
let deezer: (query: string) => DeezerEntry[] = () => [];
let asked: string[] = [];
let slowMs = 0;
let artistName = "Harbor Collective";

beforeAll(async () => {
  resetDatabase(db);
  server = await createMockHttpServer(async (request, response) => {
    const url = new URL(String(request.url), "http://metadata.test");
    asked.push(`${url.pathname}${url.search}`);
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/v1/search") {
      const found = answers[url.searchParams.get("q") ?? ""] ?? {};
      response.end(JSON.stringify({ artists: [], albums: [], tracks: [], ...(found as object) }));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, slowMs));
    const album = albums[url.pathname.split("/").at(-1) ?? ""];
    if (!album) {
      response.writeHead(404).end("{}");
      return;
    }
    const { tracks, status = "Official", ...details } = album;
    response.end(
      JSON.stringify({
        ...details,
        artistId: ARTIST,
        artists: [{ id: ARTIST, name: artistName }],
        releases: [
          {
            id: `${album.id}-release`,
            title: album.title,
            status,
            trackCount: tracks.length,
            tracks: tracks.map((track, index) => ({ ...track, trackPosition: index + 1 })),
          },
        ],
      }),
    );
  });
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      metadata: { ...settings.integrations?.metadata, baseUrl: server.url },
    },
  });
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.deezer.com") return realFetch(input, init);
    const query = url.searchParams.get("q") ?? "";
    asked.push(`deezer ${query}`);
    return Response.json({
      data: deezer(query).map(({ artist, ...entry }, index) => ({
        id: index + 1,
        ...entry,
        artist: { name: artist },
      })),
    });
  });
});

let round = 0;
beforeEach(() => {
  clearDeezerCaches();
  asked = [];
  answers = {};
  albums = {};
  deezer = () => [];
  artistName = "Harbor Collective";
  round += 1;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await server.close();
  await cleanupIsolatedState(isolatedState);
});

// Every case uses its own title and ids, so no answer comes out of a cache of another case.
function song(title: string, tied: Omit<Album, "id">, own: Omit<Album, "id">[]) {
  const id = (name: string) => `${name}-${round}`;
  const all = [
    { ...tied, id: id("tied") },
    ...own.map((album, index) => ({ ...album, id: id(`own${index}`) })),
  ];
  for (const album of all) albums[album.id] = album;
  const [track] = tied.tracks;
  answers[title.toLowerCase()] = {
    tracks: [
      {
        recordingId: "rec-tied",
        durationMs: null,
        ...track,
        title,
        artistId: ARTIST,
        artistName,
        albumId: id("tied"),
        albumTitle: tied.title,
        cover: "https://cdn.test/tied.jpg",
        listeners: 5000,
      },
    ],
    albums: all.slice(1).map((album) => ({
      id: album.id,
      title: album.title,
      artistId: ARTIST,
      artistName,
      type: album.type ?? "Single",
      secondaryTypes: album.secondaryTypes ?? [],
      releaseDate: album.releaseDate,
      cover: `https://cdn.test/${album.id}.jpg`,
      listeners: 10,
    })),
  };
}

const topOf = async (query: string) => {
  const { top, tracks } = await searchUnified(query);
  assert.equal(top?.type, "track");
  assert.ok(top.type === "track");
  assert.equal(tracks[0]?.albumMbid, top.albumMbid, "the list and the top song agree");
  return top;
};

test("a song tied to a live bootleg is tied to its own single instead", async () => {
  const title = "Santa Rides to Harbor Town";
  song(
    title,
    {
      title: "1978-12-15: Winterland",
      type: "Album",
      secondaryTypes: ["Live"],
      releaseDate: "1978-12-15",
      status: "Bootleg",
      tracks: [{ recordingId: "rec-live", title, durationMs: 491_000 }],
    },
    [
      {
        title,
        secondaryTypes: ["Live"],
        releaseDate: "1980-01-01",
        tracks: [{ recordingId: "rec-single", title, durationMs: 267_600 }],
      },
    ],
  );
  deezer = () => [
    {
      artist: "Harbor Collective",
      title: `${title} (Live at the College, December 1975)`,
      title_short: title,
      duration: 267,
      rank: 900,
    },
  ];
  const top = await topOf(title);
  assert.deepEqual(
    [top.trackMbid, top.albumTitle, top.durationMs, top.coverUrl],
    ["rec-single", title, 267_600, `https://cdn.test/own0-${round}.jpg`],
  );
});

test("a song tied to a clip gets the release that holds all of it", async () => {
  const title = "Merry Lantern Everybody";
  song(
    title,
    {
      title: "Ear Bender",
      type: "EP",
      releaseDate: "1980-11-05",
      tracks: [{ recordingId: "rec-clip", title, durationMs: 40_000 }],
    },
    [
      {
        title,
        releaseDate: "2009-01-01",
        tracks: [{ recordingId: "rec-other-clip", title, durationMs: 41_000 }],
      },
      {
        title,
        releaseDate: "2023-11-24",
        tracks: [{ recordingId: "rec-whole", title, durationMs: 223_770 }],
      },
    ],
  );
  deezer = () => [{ artist: "Harbor Collective", title, duration: 223 }];
  const top = await topOf(title);
  assert.deepEqual([top.trackMbid, top.durationMs], ["rec-whole", 223_770]);
});

test("a real short song keeps its release and its length", async () => {
  const title = "Her Little Majesty";
  song(
    title,
    {
      title: "Quiet Road",
      type: "Album",
      releaseDate: "1969-09-26",
      tracks: [{ recordingId: "rec-short", title, durationMs: 23_000 }],
    },
    [
      {
        title,
        releaseDate: "1990-01-01",
        tracks: [{ recordingId: "rec-late", title, durationMs: 24_000 }],
      },
    ],
  );
  deezer = () => [{ artist: "Harbor Collective", title, duration: 23 }];
  const top = await topOf(title);
  assert.deepEqual([top.trackMbid, top.durationMs], ["rec-short", 23_000]);
});

test("a re-recording from decades later gives way to the earlier release", async () => {
  const title = "Feliz Harbor";
  song(
    title,
    {
      title: "Behind This Lantern",
      type: "Album",
      releaseDate: "2020-01-31",
      tracks: [{ recordingId: "rec-new", title, durationMs: 187_653 }],
    },
    [
      {
        title,
        type: "EP",
        releaseDate: "2007-11-13",
        tracks: [{ recordingId: "rec-old", title, durationMs: 182_227 }],
      },
    ],
  );
  deezer = () => [
    { artist: "Harbor Collective", title: `${title} (Remix)`, duration: 300, rank: 999 },
    { artist: "Harbor Collective", title, duration: 182, rank: 500 },
    { artist: "Somebody Else", title, duration: 210, rank: 999 },
  ];
  assert.equal((await topOf(title)).trackMbid, "rec-old");
});

test("a song on its own album stays there without asking anyone else", async () => {
  const title = "Cruel Harbor";
  song(
    title,
    {
      title: "Lover",
      type: "Album",
      releaseDate: "2019-08-23",
      tracks: [{ recordingId: "rec-album", title, durationMs: 178_426 }],
    },
    [
      {
        title,
        releaseDate: "2023-06-20",
        tracks: [{ recordingId: "rec-single", title, durationMs: 178_000 }],
      },
    ],
  );
  const top = await topOf(title);
  assert.deepEqual([top.trackMbid, top.albumTitle], ["rec-album", "Lover"]);
  assert.deepEqual(
    asked.filter((entry) => entry.startsWith("deezer") || entry.includes("own0")),
    [],
  );
});

test("a release that holds another version of the song is no home for it", async () => {
  const title = "Lantern in Hollis";
  song(
    title,
    {
      title: "Tougher",
      type: "Album",
      secondaryTypes: ["Compilation"],
      releaseDate: "1988-05-17",
      tracks: [{ recordingId: "rec-album", title, durationMs: 178_613 }],
    },
    [
      {
        title,
        secondaryTypes: ["Remix"],
        releaseDate: "1987-01-01",
        tracks: [{ recordingId: "rec-remix-single", title, durationMs: 178_000 }],
      },
      {
        title,
        releaseDate: "1989-01-01",
        tracks: [
          { recordingId: "rec-remix", title: `${title} (Club Remix)`, durationMs: 178_000 },
          { recordingId: "rec-long", title, durationMs: 402_000 },
        ],
      },
    ],
  );
  assert.equal((await topOf(title)).trackMbid, "rec-album");
});

test("a search still answers when the releases or Deezer cannot be read", async () => {
  const title = "Silent Harbor";
  song(
    title,
    {
      title: "Odd Bootleg",
      type: "Album",
      secondaryTypes: ["Live"],
      tracks: [{ recordingId: "rec-live", title, durationMs: 200_000 }],
    },
    [{ title, releaseDate: "1980-01-01", tracks: [] }],
  );
  albums = {};
  assert.equal((await topOf(title)).trackMbid, "rec-live");
});

test("a spelling the song database does not know is looked up by the song's name", async () => {
  artistName = "Run‐D.M.C.";
  const title = "Christmas on the Pier";
  song(
    title,
    {
      title: "Tougher",
      type: "Album",
      releaseDate: "1988-05-17",
      tracks: [{ recordingId: "rec-pier", title, durationMs: 178_613 }],
    },
    [],
  );
  const answer = answers[title.toLowerCase()] as { tracks: Record<string, unknown>[] };
  answer.tracks.unshift({
    recordingId: "rec-cover",
    title,
    artistName: "American Lanterns",
    listeners: 90_000,
  });
  deezer = () => [
    { artist: "The Karaoke Channel", title: `${title} (Karaoke Version)`, duration: 187 },
    { artist: "Run DMC", title, duration: 178 },
  ];
  const { top, tracks } = await searchUnified("Run-DMC Christmas on the Pier");
  assert.ok(top?.type === "track");
  assert.deepEqual([top.trackMbid, top.artistName], ["rec-pier", "Run‐D.M.C."]);
  assert.equal(tracks.length, 1);
});

test("a search for nothing real stays empty", async () => {
  deezer = () => [{ artist: "Bullet", title: "I Don't Trust Tomorrow", duration: 219 }];
  const { top, tracks } = await searchUnified("my shopping list for tomorrow");
  assert.equal(top, null);
  assert.deepEqual(tracks, []);
  asked = [];
  await searchUnified("tomorro");
  assert.deepEqual(
    asked.filter((entry) => entry.startsWith("deezer")),
    [],
    "one word asks nobody else",
  );
  assert.ok(
    home.spellingLikeness(
      "guns and roses sweet child of mine",
      "Guns N' Roses Sweet Child O' Mine",
    ) >= 0.75,
  );
  assert.ok(
    home.spellingLikeness("christmas in hollis run-dmc", "Run DMC Christmas In Hollis") >= 0.75,
  );
});

test("a requested song keeps its own length when the matched release only has a clip", async () => {
  const title = "Lantern Clip Song";
  albums["clip-album"] = {
    id: "clip-album",
    title: "Ear Bender",
    type: "EP",
    tracks: [{ recordingId: "rec-clip", title, durationMs: 40_000 }],
  };
  const request = {
    artistName,
    artistMbid: ARTIST,
    trackName: title,
    albumName: "Ear Bender",
    albumMbid: "clip-album",
    trackMbid: "rec-clip",
  };
  const whole = await context.resolveTrackSearchContext({ ...request, durationMs: 223_000 });
  assert.deepEqual(
    [whole.durationMs, whole.albumMbid, whole.trackMbid, whole.albumName],
    [223_000, null, null, null],
  );
  const clip = await context.resolveTrackSearchContext({ ...request, durationMs: 40_000 });
  assert.deepEqual([clip.durationMs, clip.albumMbid], [40_000, "clip-album"]);
});

test("a famous song tops an artist of the same name whom hardly anybody plays", async () => {
  const catalog = (artistListeners: number) => ({
    artists: [{ id: "artist-billie", name: "Billie Lantern", listeners: artistListeners }],
    tracks: [
      {
        recordingId: "rec-billie",
        title: "Billie Lantern",
        artistName: "Harbor Collective",
        listeners: 22_000,
      },
    ],
  });
  answers["billie lantern"] = catalog(11);
  assert.equal((await searchUnified("Billie Lantern")).top?.type, "track");
  answers["the billie lantern"] = catalog(90_000);
  assert.equal((await searchUnified("The Billie Lantern")).top?.type, "artist");
});

test("a song found by half of the artist's name is checked, songs of a searched artist are not", async () => {
  const title = "Midnight on the Harbor Wall";
  song(
    title,
    {
      title: "1978-12-15: Winterland",
      type: "Album",
      secondaryTypes: ["Live"],
      releaseDate: "1978-12-15",
      tracks: [{ recordingId: "rec-live", title, durationMs: 491_000 }],
    },
    [
      {
        title,
        releaseDate: "1980-01-01",
        tracks: [{ recordingId: "rec-single", title, durationMs: 267_600 }],
      },
    ],
  );
  deezer = () => [{ artist: "Harbor Collective", title, duration: 267 }];
  const answer = answers[title.toLowerCase()] as object;
  answers[`collective ${title.toLowerCase()}`] = answer;
  const byHalf = await searchUnified(`Collective ${title}`);
  assert.equal(byHalf.tracks[0]?.trackMbid, "rec-single");

  asked = [];
  answers["harbor collective"] = {
    ...answer,
    artists: [{ id: ARTIST, name: "Harbor Collective", listeners: 90_000 }],
  };
  const artist = await searchUnified("Harbor Collective");
  assert.equal(artist.top?.type, "artist");
  assert.equal(asked.length, 1, "only the search itself");
});

test("a version named in the title is not swapped for the original", async () => {
  const title = "Suspicious Harbor (Viva Lantern)";
  song(
    title,
    {
      title: "Remixes",
      type: "Album",
      secondaryTypes: ["Remix"],
      releaseDate: "2010-12-13",
      tracks: [{ recordingId: "rec-viva", title, durationMs: 264_000 }],
    },
    [
      {
        title: "Suspicious Harbor",
        releaseDate: "1969-08-01",
        tracks: [{ recordingId: "rec-original", title: "Suspicious Harbor", durationMs: 262_000 }],
      },
    ],
  );
  deezer = () => [{ artist: "Harbor Collective", title, duration: 264 }];
  assert.equal((await topOf(title)).trackMbid, "rec-viva");
});

test("a check that ran out of time is not remembered", async () => {
  const title = "Slow Lantern";
  song(
    title,
    {
      title: "Odd Bootleg",
      type: "Album",
      secondaryTypes: ["Live"],
      tracks: [{ recordingId: "rec-live", title, durationMs: 491_000 }],
    },
    [
      {
        title,
        releaseDate: "1980-01-01",
        tracks: [{ recordingId: "rec-single", title, durationMs: 200_000 }],
      },
    ],
  );
  deezer = () => [{ artist: "Harbor Collective", title, duration: 200 }];
  slowMs = 1_800;
  assert.equal((await topOf(title)).trackMbid, "rec-live");
  slowMs = 0;
  assert.equal((await topOf(title)).trackMbid, "rec-single");
});

test("two entries that turn out to be one recording are listed once, under the first name", async () => {
  const title = "Come Home to the Harbor";
  song(
    title,
    {
      title: "Long Road",
      type: "Album",
      releaseDate: "2007-10-30",
      tracks: [{ recordingId: "rec-late", title, durationMs: 180_000 }],
    },
    [
      {
        title,
        releaseDate: "1978-11-27",
        tracks: [{ recordingId: "rec-single", title, durationMs: 177_440 }],
      },
    ],
  );
  const answer = answers[title.toLowerCase()] as { tracks: Record<string, unknown>[] };
  answer.tracks.push({
    ...answer.tracks[0],
    recordingId: "rec-legacy",
    title: `${title} (single version)`,
    listeners: 40,
  });
  deezer = () => [{ artist: "Harbor Collective", title, duration: 177 }];
  const { tracks } = await searchUnified(title);
  assert.deepEqual(
    tracks.map((track) => [track.trackMbid, track.title]),
    [["rec-single", title]],
  );
});
