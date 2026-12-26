import { getLibraryForAlbumReferences } from "./libraryQueryService.ts";
import { getAlbumTracksByAlbumMbid } from "./providers/metadataProvider.ts";
import { chooseAlbumEdition } from "./releaseResolver.ts";
import { createRemovedSongCheck } from "./removedSongs.ts";
import { parseId } from "./subsonicLibraryService.ts";
import { isSameSongTitle } from "./trackMatching/titleText.ts";

// LOCAL PATCH (missing songs): which songs of an album the Library does not
// have, for the album page of a phone that only sees the songs it can play.
// The list is the edition Aurral's own album page shows and an album request
// downloads, so "Get the rest" brings exactly these songs. Songs that are gone
// on purpose are not missing, and that request leaves them out too.

type ReleaseTrack = Awaited<ReturnType<typeof getAlbumTracksByAlbumMbid>>[number];
type OwnedTrack = { mbid?: string | null; title?: string | null };

const mbidOf = (value: string | null | undefined) => String(value || "").trim();

// Pairs each song of the release with one owned song, by its recording first and then by its title.
export function unmatchedReleaseTracks<
  Track extends Pick<ReleaseTrack, "recordingId" | "id" | "title">,
>(release: readonly Track[], owned: readonly OwnedTrack[]) {
  const left = new Set(owned);
  const take = (matches: (track: OwnedTrack) => boolean) => {
    for (const track of left) {
      if (matches(track)) return left.delete(track);
    }
    return false;
  };
  const byRecording = release.filter((track) => {
    const recording = mbidOf(track.recordingId || track.id);
    return !recording || !take((entry) => mbidOf(entry.mbid) === recording);
  });
  return byRecording.filter((track) => !take((entry) => isSameSongTitle(entry.title, track.title)));
}

function readLibraryAlbum(albumId: string) {
  const parsed = parseId(albumId);
  if (parsed?.kind !== "album") return null;
  const library = getLibraryForAlbumReferences({
    source: "all",
    availableOnly: true,
    references: [parsed.key],
    includeOtherCopies: true,
  });
  const album =
    library.albums.find((entry) => entry.identityKey === parsed.key) ?? library.albums[0];
  if (!album?.releaseGroupMbid) return null;
  const artist = library.artists.find((entry) => String(entry.id) === String(album.artistId));
  return {
    albumMbid: album.releaseGroupMbid,
    albumName: album.title,
    artistMbid: artist?.mbid || null,
    artistName: artist?.name || album.albumArtist || "",
    owned: library.tracks.filter((track) =>
      track.albums.some((place) => String(place.albumId) === String(album.id)),
    ),
  };
}

const missingTrack = (track: ReleaseTrack) => ({
  title: track.title,
  trackNumber: track.trackPosition || track.trackNumber || null,
  discNumber: track.mediumNumber || 1,
  durationMs: track.durationMs || null,
});

export async function readMissingAlbumTracks(albumId: string) {
  const unknown = { known: false as const };
  const album = readLibraryAlbum(albumId);
  if (!album?.owned.length) return unknown;
  const { owned, ...names } = album;
  const release = await getAlbumTracksByAlbumMbid(album.albumMbid, {
    chooseRelease: (group) => chooseAlbumEdition(group, undefined),
  });
  if (!release.length) return unknown;
  const unmatched = unmatchedReleaseTracks(release, owned);
  const matched = release.length - unmatched.length;
  // Most of the album's own songs are not on that list: it is another album's list.
  if (matched * 2 < owned.length) return unknown;
  const isRemoved = createRemovedSongCheck(names);
  const missing = unmatched.filter(
    (track) =>
      !isRemoved({
        mbid: mbidOf(track.recordingId || track.id),
        title: track.title,
        artistNames: track.credits?.map((credit) => credit.name),
      }),
  );
  return {
    known: true as const,
    complete: missing.length === 0,
    ...names,
    total: matched + missing.length,
    owned: matched,
    missing: missing.map(missingTrack),
  };
}
