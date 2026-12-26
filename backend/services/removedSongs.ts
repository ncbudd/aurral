import { isBlockedByList, loadFlowBlocklist } from "./flows/contentBlocklist.ts";
import { indexArtistExclusions } from "./monitoringStore.ts";

// LOCAL PATCH (missing songs): songs that are gone on purpose, because a person
// deleted them or the operator's list blocks them. An album keeps its other
// songs, so without this its gaps would be filled with exactly these songs.

type AlbumNames = {
  artistMbid?: string | null;
  artistName?: string | null;
  albumName?: string | null;
};
type SongNames = {
  mbid?: string | null;
  title?: string | null;
  artistNames?: readonly (string | null | undefined)[];
};

export function createRemovedSongCheck({ artistMbid, artistName, albumName }: AlbumNames) {
  const blocklist = loadFlowBlocklist();
  const exclusions = artistMbid ? indexArtistExclusions(artistMbid) : null;
  return ({ mbid, title, artistNames = [] }: SongNames) =>
    exclusions?.isTrackExcluded({ mbid, title }) === true ||
    isBlockedByList(
      {
        artistName,
        albumName,
        trackName: title,
        artistAliases: artistNames.filter((name): name is string => Boolean(name)),
      },
      blocklist,
    );
}
