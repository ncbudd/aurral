import { test, type TestContext } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ICommonTagsResult } from "music-metadata";
import { db } from "../../backend/config/db-sqlite.ts";
import { musicbrainzArtistNameCache } from "../../backend/services/apiClients/musicbrainz.ts";
import { checkLibraryArtistNames } from "../../backend/services/artistNameCheck.ts";
import { scanMusicRoot } from "../../backend/services/libraryFileScanner.ts";
import { upsertLibraryTrack } from "../../backend/services/libraryMediaStore.ts";

type Song = { file: string; common: Partial<ICommonTagsResult> };

const mbid = (seed: number) => `7a000000-0000-4000-8000-${String(seed).padStart(12, "0")}`;

async function createLibrary(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-artist-names-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  return async (songs: Song[]) => {
    const files = songs.map((song) => ({ ...song, path: path.join(root, song.file) }));
    for (const file of files) {
      await mkdir(path.dirname(file.path), { recursive: true });
      await writeFile(file.path, "audio");
    }
    await scanMusicRoot({
      rootPath: root,
      filePaths: files.map((file) => file.path),
      force: true,
      syncSearch: false,
      metadataReader: async (filePath) => ({
        common: files.find((file) => file.path === filePath)?.common,
      }),
    });
    return files.map((file) => file.path);
  };
}

const nameOf = (id: string) =>
  db.prepare<[string], string>("SELECT name FROM library_artists WHERE mbid = ?").pluck().get(id);

const song = (
  artist: string,
  id: string,
  album: string,
  title: string,
  extra: Partial<ICommonTagsResult> = {},
): Song => ({
  file: `${artist}/${album}/${title}.flac`,
  common: {
    artist,
    albumArtist: artist,
    album,
    title,
    mbArtistId: [id],
    mbAlbumArtistId: [id],
    ...extra,
  },
});

test("an artist a guest's file named takes the name most of its files carry once the provider confirms it", async (t) => {
  const scan = await createLibrary(t);
  const band = mbid(1);
  const guest = mbid(2);
  // The guest's song carries the band's ID as its album artist, and is read first.
  await scan([song("Guest One", guest, "Family Album", "Guest Song", { mbAlbumArtistId: [band] })]);
  assert.equal(nameOf(band), "Guest One");
  const files = await scan([
    song("The Band One", band, "Family Album", "First"),
    song("The Band One", band, "Family Album", "Second"),
  ]);
  assert.equal(nameOf(band), "Guest One");
  // A listed song without a file inherited the wrong name.
  const listed = upsertLibraryTrack({
    identityKey: `recording:${mbid(3)}`,
    mbid: mbid(3),
    title: "Missing",
    artistName: "Guest One",
    artistMbids: [band],
    monitored: false,
  });

  musicbrainzArtistNameCache.set(band, "The Band One");
  assert.equal(await checkLibraryArtistNames(files), true);

  assert.equal(nameOf(band), "The Band One");
  assert.equal(
    db
      .prepare<[number], string>("SELECT artist_name FROM library_tracks WHERE id = ?")
      .pluck()
      .get(listed.id),
    "The Band One",
  );
  assert.equal(await checkLibraryArtistNames(files), false);
});

test("a full scan checks every artist, and asks the provider once about a name it keeps", async (t) => {
  const scan = await createLibrary(t);
  const renamed = mbid(11);
  await scan([song("New Name Eleven", renamed, "Now", "One")]);
  await scan([
    song("Old Name Eleven", renamed, "Then", "Two"),
    song("Old Name Eleven", renamed, "Then", "Three"),
  ]);
  musicbrainzArtistNameCache.set(renamed, "New Name Eleven");
  assert.equal(await checkLibraryArtistNames(), false);
  assert.equal(nameOf(renamed), "New Name Eleven");

  // Checked names are kept with the artist, so the answer is not asked for again.
  musicbrainzArtistNameCache.set(renamed, "Old Name Eleven");
  assert.equal(await checkLibraryArtistNames(), false);
  assert.equal(nameOf(renamed), "New Name Eleven");
});

test("a name none of the files carry, and a provider without an answer, leave the artist alone", async (t) => {
  const scan = await createLibrary(t);
  const script = mbid(21);
  const silent = mbid(22);
  await scan([
    song("Guest Two", mbid(23), "Songs", "One", { mbAlbumArtistId: [script] }),
    song("Guest Three", mbid(24), "Tunes", "One", { mbAlbumArtistId: [silent] }),
  ]);
  await scan([
    song("Latin Spelling", script, "Songs", "Two"),
    song("Quiet Band", silent, "Tunes", "Two"),
  ]);
  musicbrainzArtistNameCache.set(script, "ネイティブ");
  musicbrainzArtistNameCache.set(silent, null);
  assert.equal(await checkLibraryArtistNames(), false);
  assert.equal(nameOf(script), "Guest Two");
  assert.equal(nameOf(silent), "Guest Three");

  musicbrainzArtistNameCache.set(silent, "Quiet Band");
  assert.equal(await checkLibraryArtistNames(), true);
  assert.equal(nameOf(silent), "Quiet Band");
});

test("a track number in the album artist tag does not split the album, and 311 stays an artist", async (t) => {
  const scan = await createLibrary(t);
  await scan([
    {
      file: "01/Numbered Letters/01 - First.mp3",
      common: { artist: "Numbered Band", albumArtist: "01", album: "Numbered Letters", title: "A" },
    },
    {
      file: "02/Numbered Letters/02 - Second.mp3",
      common: { artist: "Numbered Band", albumArtist: "02", album: "Numbered Letters", title: "B" },
    },
    {
      file: "311/Soundsystem Test/01 - Guest.mp3",
      common: { artist: "Someone", albumArtist: "311", album: "Soundsystem Test", title: "C" },
    },
  ]);
  const owners = (title: string) =>
    db
      .prepare<[string], string>(
        `SELECT artist.name FROM library_albums AS album
         JOIN library_artists AS artist ON artist.id = album.artist_id
         WHERE album.title = ?`,
      )
      .pluck()
      .all(title);
  assert.deepEqual(owners("Numbered Letters"), ["Numbered Band"]);
  assert.deepEqual(owners("Soundsystem Test"), ["311"]);
});
