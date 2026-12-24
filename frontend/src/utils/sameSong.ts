type NamedSong = { title?: unknown; artistName?: unknown };

const words = (value: unknown) =>
  String(value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// "Song - Remastered 2011" is the same song; "Song - Live" is not.
const songTitle = (value: unknown) =>
  words(
    String(value ?? "").replace(
      /\s+-\s+[^-]*\b(?:remaster(?:ed)?|mono|stereo|version|edit)\b[^-]*$/i,
      "",
    ),
  );

const holds = (outer: string, inner: string) => ` ${outer} `.includes(` ${inner} `);

/**
 * Whether a Library track is the song a search result names: the same title apart from brackets
 * and remaster notes, and one artist credit holding the other as whole words. "Run" is not
 * "Running Up That Hill".
 */
export function isSameSearchSong(wanted: NamedSong, track: NamedSong) {
  const title = songTitle(wanted.title);
  if (!title || title !== songTitle(track.title)) return false;
  const artist = words(wanted.artistName);
  if (!artist) return true;
  const other = words(track.artistName);
  return Boolean(other) && (holds(other, artist) || holds(artist, other));
}
