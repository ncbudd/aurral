import * as v from "valibot";
import { isVariousArtistsCredit } from "../../lib/artistCredit.ts";
import { db } from "../config/db-sqlite.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { getSong } from "./subsonicLibraryService.ts";
import { readLocalWrappedHistory } from "./wrapped/history.ts";
import { mergeWrappedPlays, wrappedKey, type WrappedPlay } from "./wrapped/metrics.ts";

// LOCAL PATCH (your listening): one month of a listener's own plays, for client apps.

const DAY_MS = 86_400_000;
const TOP = 20;
const DEFAULT_SONG_MS = 4 * 60_000;

export const monthInput = v.pipe(v.string(), v.regex(/^(19|20)\d\d-(0[1-9]|1[0-2])$/));

const firstPlay = db.prepare<[number], { at: number | null }>(
  "SELECT MIN(played_at) AS at FROM play_events WHERE user_id = ?",
);

function monthNamer(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" });
  return (at: number) => {
    const parts = new Map(format.formatToParts(at).map(({ type, value }) => [type, value]));
    return `${parts.get("year")}-${parts.get("month")}`;
  };
}

// The month a day wider on both sides, whatever the time zone; the plays are cut to size by their own date.
function playsOfMonth(userId: number, month: string, timeZone: string) {
  const [year = 0, number = 1] = month.split("-").map(Number);
  const monthOf = monthNamer(timeZone);
  const period = {
    year,
    timeZone,
    start: Date.UTC(year, number - 1, 1) - DAY_MS,
    end: Date.UTC(year, number, 1) + DAY_MS,
  };
  return mergeWrappedPlays(readLocalWrappedHistory(userId, period)).filter(
    (play) => monthOf(play.playedAt) === month,
  );
}

// "Drake feat. Rihanna" on a Drake album is a play of Drake.
function artistOf(play: WrappedPlay) {
  const main = play.albumArtist?.trim();
  if (!main || isVariousArtistsCredit(main)) return play.artist;
  return wrappedKey(play.artist).startsWith(wrappedKey(main)) ? main : play.artist;
}

type Row = { name: string; plays: number; ms: number; last: number; play: WrappedPlay };

function tally(rows: Map<string, Row>, key: string, name: string, play: WrappedPlay, ms: number) {
  const row = rows.get(key) ?? { name, plays: 0, ms: 0, last: 0, play };
  row.plays += 1;
  row.ms += ms;
  if (play.playedAt >= row.last) {
    row.last = play.playedAt;
    row.play = play;
  }
  rows.set(key, row);
}

const top = (rows: Map<string, Row>) =>
  [...rows.values()]
    .sort((a, b) => b.plays - a.plays || b.ms - a.ms || a.name.localeCompare(b.name))
    .slice(0, TOP);

const minutes = (ms: number) => Math.round(ms / 60_000);

export function listeningMonth(user: RequestUser, month: string, timeZone: string) {
  const plays = playsOfMonth(user.id, month, timeZone);
  const songs = new Map<string, Row>();
  const artists = new Map<string, Row>();
  let total = 0;
  for (const play of plays) {
    const ms = play.durationMs && play.durationMs > 0 ? play.durationMs : DEFAULT_SONG_MS;
    total += ms;
    const artist = artistOf(play);
    tally(songs, `${wrappedKey(artist)}\u0000${wrappedKey(play.title)}`, play.title, play, ms);
    if (!isVariousArtistsCredit(artist, play.artistMbid)) {
      tally(artists, wrappedKey(artist), artist, play, ms);
    }
  }
  const songOf = (play: WrappedPlay) =>
    play.eventTrackId ? getSong(play.eventTrackId, user) : null;
  const first = firstPlay.get(user.id)?.at;
  return {
    month,
    firstMonth: first ? monthNamer(timeZone)(first) : null,
    minutes: minutes(total),
    plays: plays.length,
    songCount: songs.size,
    artistCount: artists.size,
    songs: top(songs).map((row) => ({
      title: row.name,
      artist: row.play.artist,
      album: row.play.album ?? null,
      plays: row.plays,
      minutes: minutes(row.ms),
      song: songOf(row.play),
    })),
    artists: top(artists).map((row) => {
      const song = songOf(row.play);
      return {
        name: row.name,
        plays: row.plays,
        minutes: minutes(row.ms),
        artistId: song?.artistId ?? null,
        // An artist's id is also the name of the artist's own picture.
        coverArt: song?.artistId ?? song?.coverArt ?? null,
      };
    }),
  };
}
