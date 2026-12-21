import { useEffect, useRef, useState, type ReactNode } from "react";
import { Download, Music, Pause, Play } from "./icons";
import AddActionButton from "./AddActionButton";
import { DotLoader } from "./DotLoader";
import { ReleaseCoverImage } from "./ReleaseCoverImage";
import SearchLibraryCheck from "./SearchLibraryCheck";
import RouteLink from "./RouteLink";
import Tooltip from "./Tooltip";
import type { QueueMenuItem } from "./TrackPlaylistMenu";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import { useQueueTrackActions } from "../hooks/useQueueTrackActions";
import { useAddTrackToLibrary } from "../hooks/useAddTrackToLibrary";
import { normalizePreviewTrack, normalizeStreamQueueTrack } from "../utils/audioQueue";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import {
  getSearchResultKey,
  getSearchResultLink,
  getTrackAlbumLink,
  getTrackArtistLink,
  type SearchItem,
} from "../utils/searchNavigation";
import { trackDownloadActionLabel } from "../utils/trackDownloadLabel.ts";
import { formatDuration } from "../pages/library/libraryShared.tsx";
import { searchTrackPayload } from "../pages/searchPageUtils.ts";
import { librarySearchQuery } from "../utils/api/endpoints/search.ts";
import { queryClient } from "../queryClient.ts";
import { useToast } from "../contexts/ToastContext";

type SearchSongListProps = {
  songs: SearchItem[];
  label: string;
  query: string;
  canDownload: boolean;
  renderMenu: (song: SearchItem, queueItems: QueueMenuItem[]) => ReactNode;
};

const coverPlaceholder = (
  <span className="search-song__placeholder" aria-hidden="true">
    <Music className="artist-icon-sm" />
  </span>
);

function songQueueTrack(song: SearchItem) {
  const track = {
    id: song.id,
    title: song.title,
    artistMbid: song.artistMbid,
    albumMbid: song.albumMbid,
    trackMbid: song.trackMbid,
    durationMs: song.durationMs,
    albumName: song.albumTitle,
    artworkUrl: song.coverUrl,
  };
  if (song.streamPath) {
    return normalizeStreamQueueTrack({
      ...track,
      artistName: song.artistName,
      libraryTrackId: song.libraryTrackId ?? song.id,
      libraryAlbumId: song.libraryAlbumId,
      libraryArtistId: song.libraryArtistId ?? null,
      streamPath: song.streamPath,
    });
  }
  const artistName = song.artistName?.trim();
  const title = song.title?.trim();
  if (song.inLibrary || !artistName || !title) return null;
  return normalizePreviewTrack(
    {
      ...track,
      id: track.id || `search:${JSON.stringify([artistName, title])}`,
      preview_url: deezerPreviewSearchPath(artistName, title, song.durationMs),
    },
    artistName,
  );
}

function resolveSongVerb(playing: boolean, isPreview: boolean) {
  if (playing) return "Pause";
  return isPreview ? "Preview" : "Play";
}

export function useSongPlayback(song: SearchItem) {
  const { currentTrack, isPlaying, isStarting, isLoading, playTrack, togglePlayPause } =
    useAudioQueue();
  const track = songQueueTrack(song);
  if (!track) return null;
  const current = currentTrack?.id === track.id;
  const playing = current && (isPlaying || isStarting);
  return {
    track,
    playing,
    loading: current && isLoading,
    verb: resolveSongVerb(playing, Boolean(track.isPreview)),
    toggle: () => (current ? togglePlayPause() : playTrack(track)),
  };
}

type SongPlayback = ReturnType<typeof useSongPlayback>;

// LOCAL PATCH (2026-11-21): pressing play on a song that is not in the
// library downloads it, waits for the file, then starts playing it.
const DOWNLOAD_PLAY_POLL_MS = 5_000;
const DOWNLOAD_PLAY_TIMEOUT_MS = 5 * 60_000;
const normalizeName = (value: unknown) =>
  String(value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

async function findPlayableLibraryTrack(song: SearchItem) {
  const title = normalizeName(song.title);
  const artist = normalizeName(song.artistName);
  if (!title) return null;
  const result = await queryClient.fetchQuery({
    ...librarySearchQuery(`${song.artistName || ""} ${song.title || ""}`.trim(), 20),
    staleTime: 0,
  });
  return (
    result.tracks.find((track) => {
      if (!track.streamPath) return false;
      const t = normalizeName(track.title);
      const a = normalizeName(track.artistName);
      const titleOk = t === title || t.startsWith(title) || title.startsWith(t);
      const artistOk = !artist || !a || a.includes(artist) || artist.includes(a);
      return titleOk && artistOk;
    }) || null
  );
}

export function useDownloadAndPlay(song: SearchItem) {
  const { playTrack } = useAudioQueue();
  const { addTrackToLibrary } = useAddTrackToLibrary();
  const { showInfo, showError } = useToast();
  const [waiting, setWaiting] = useState(false);
  const cancelled = useRef(false);
  useEffect(() => {
    cancelled.current = false;
    return () => {
      cancelled.current = true;
    };
  }, []);
  const start = async () => {
    if (waiting) return;
    setWaiting(true);
    try {
      const ready = await findPlayableLibraryTrack(song).catch(() => null);
      if (!ready) {
        await addTrackToLibrary(searchTrackPayload(song), String(song.key ?? song.id));
        showInfo(`Downloading ${song.title}. It will start playing when it's ready.`);
      }
      const deadline = Date.now() + DOWNLOAD_PLAY_TIMEOUT_MS;
      let found = ready;
      while (!found && !cancelled.current && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_PLAY_POLL_MS));
        found = await findPlayableLibraryTrack(song).catch(() => null);
      }
      if (cancelled.current) return;
      const track = found ? songQueueTrack(found) : null;
      if (track) {
        playTrack(track);
      } else {
        showError(`${song.title} is still downloading. Check Activity for progress.`);
      }
    } finally {
      if (!cancelled.current) setWaiting(false);
    }
  };
  return { waiting, start };
}

function DownloadPlayCover({ song }: { song: SearchItem }) {
  const { waiting, start } = useDownloadAndPlay(song);
  const label = waiting ? `Downloading ${song.title}` : `Play ${song.title}`;
  return (
    <Tooltip content={label}>
      <button
        type="button"
        className="search-song__cover search-song__play"
        aria-label={label}
        disabled={waiting}
        onClick={() => void start()}
      >
        <ReleaseCoverImage src={song.coverUrl} alt="" sizes="3rem" placeholder={coverPlaceholder} />
        <span className="search-song__play-icon" aria-hidden="true">
          {waiting ? <DotLoader size="sm" label={null} /> : <Play />}
        </span>
      </button>
    </Tooltip>
  );
}

function SongCover({ song, playback }: { song: SearchItem; playback: SongPlayback }) {
  const cover = (
    <ReleaseCoverImage src={song.coverUrl} alt="" sizes="3rem" placeholder={coverPlaceholder} />
  );
  if (!playback) return <span className="search-song__cover">{cover}</span>;
  const label = `${playback.verb} ${song.title}`;
  return (
    <Tooltip content={label}>
      <button
        type="button"
        className={`search-song__cover search-song__play${playback.playing ? " is-playing" : ""}`}
        aria-label={label}
        aria-busy={playback.loading || undefined}
        onClick={playback.toggle}
      >
        {cover}
        <span className="search-song__play-icon" aria-hidden="true">
          {playback.playing ? <Pause /> : <Play />}
        </span>
      </button>
    </Tooltip>
  );
}

function resolveDownloadState(downloading: boolean, submitting: boolean) {
  if (downloading) return "downloading" as const;
  if (submitting) return "submitting" as const;
  return null;
}

export function SongDownload({
  song,
  showLabel = false,
}: {
  song: SearchItem;
  showLabel?: boolean;
}) {
  const { savingKeys, addTrackToLibrary } = useAddTrackToLibrary();
  const { isTrackDownloading } = useActiveDownloads();
  const savingKey = String(song.key ?? song.id);
  const downloading = isTrackDownloading(song);
  const submitting = savingKeys.has(savingKey);
  const busy = downloading || submitting;
  const label = trackDownloadActionLabel(resolveDownloadState(downloading, submitting));
  const add = () => void addTrackToLibrary(searchTrackPayload(song), savingKey);
  if (showLabel) {
    return (
      <AddActionButton label={label} className="btn-secondary" disabled={busy} onAdd={add}>
        {busy ? <DotLoader size="sm" label={null} /> : <Download aria-hidden="true" />}
        {busy ? label : "Download"}
      </AddActionButton>
    );
  }
  return (
    <AddActionButton
      icon={Download}
      label={label}
      aria-label={`${label}: ${song.title}`}
      busy={busy}
      disabled={busy}
      onAdd={add}
    />
  );
}

function TextLink({ link, text }: { link: { to: string; state?: unknown } | null; text: string }) {
  if (!link) return text;
  return (
    <RouteLink to={link.to} state={link.state} className="search-song__link">
      {text}
    </RouteLink>
  );
}

function buildSongQueueItems(
  playback: SongPlayback,
  getQueueItems: ReturnType<typeof useQueueTrackActions>,
): QueueMenuItem[] {
  if (!playback) return [];
  return getQueueItems(playback.track);
}

function SongRow({
  song,
  query,
  canDownload,
  renderMenu,
}: Omit<SearchSongListProps, "songs" | "label"> & { song: SearchItem }) {
  const playback = useSongPlayback(song);
  const getQueueItems = useQueueTrackActions();
  const link = getSearchResultLink(song, { query });
  const title = song.title || "";
  const album = song.albumTitle || "";
  const artistLink = getTrackArtistLink(song);
  const albumLink = album ? getTrackAlbumLink(song) : null;
  const queueItems = buildSongQueueItems(playback, getQueueItems);
  return (
    <div className="search-song" role="listitem" data-library-menu-target>
      {!playback && canDownload && !song.inLibrary ? (
        <DownloadPlayCover song={song} />
      ) : (
        <SongCover song={song} playback={playback} />
      )}
      <div className="search-song__copy">
        <span className="search-song__title">
          <Tooltip content={title}>
            {link ? (
              <RouteLink to={link.to} state={link.state} className="search-song__link">
                {title}
              </RouteLink>
            ) : (
              <span className="search-song__link">{title}</span>
            )}
          </Tooltip>
          {song.inLibrary ? <SearchLibraryCheck size="sm" /> : null}
        </span>
        <span className="search-song__artist">
          <TextLink link={artistLink} text={song.artistName || ""} />
          {album ? (
            <span className="search-song__artist-album">
              {" · "}
              <TextLink link={albumLink} text={album} />
            </span>
          ) : null}
        </span>
      </div>
      <span className="search-song__album">
        {album ? <TextLink link={albumLink} text={album} /> : null}
      </span>
      <span className="search-song__time">{formatDuration(song.durationMs)}</span>
      <span className="search-song__actions">
        {canDownload && !song.inLibrary ? <SongDownload song={song} /> : null}
        {renderMenu(song, queueItems)}
      </span>
    </div>
  );
}

export default function SearchSongList({ songs, label, ...rowProps }: SearchSongListProps) {
  return (
    <div className="search-songs" role="list" aria-label={label}>
      {songs.map((song, index) => (
        <SongRow key={getSearchResultKey(song, index)} song={song} {...rowProps} />
      ))}
    </div>
  );
}
