import { hasNextCandidate } from "./pipelineHelpers.ts";
import { classifyAdvertisedQuality } from "./qualityProfileModel.ts";

// LOCAL PATCH (slow sources): while a person waits for a song, a source that
// crawls, or that leaves the song in its queue, gives way to the next one that
// has the same quality. It is not given up: it is asked again once the others
// had their turn, and then keeps the usual time. Bulk work never does this.

export const WAITED_QUEUE_MS = 90 * 1000;
export const PACE_WINDOW_MS = 30 * 1000;
export const SLOW_BYTES_PER_SECOND = 100 * 1024;
export const SLOW_REMAINING_SECONDS = 90;
export const MAX_QUICK_SWITCHES = 4;

export type TransferPace = { at: number; bytes: number };

type AdvertisedFile = NonNullable<Parameters<typeof classifyAdvertisedQuality>[2]> & {
  file?: string | null;
  bitrate?: unknown;
  bitRate?: unknown;
};
type Candidate = {
  raw: AdvertisedFile;
  evaluation?: { decision?: string | null };
  cameBack?: boolean;
};
type Waited = {
  waitedFor?: boolean;
  candidates?: Candidate[];
  candidateIndex?: number;
  pace?: TransferPace | null;
};
type Transfer = { size?: unknown; bytesTransferred?: unknown } | null | undefined;

const extensionOf = (file: string | null | undefined) =>
  /\.([a-z0-9]+)\s*$/i.exec(String(file || ""))?.[1]?.toLowerCase() ?? "";

function qualityKey({ raw, evaluation }: Candidate) {
  const tier = classifyAdvertisedQuality(raw.file, raw.bitrate ?? raw.bitRate, raw);
  return `${evaluation?.decision ?? ""}|${tier ?? extensionOf(raw.file)}`;
}

// Whether another source of the same quality has not had its turn yet.
export function mayLeaveSource(payload: Waited) {
  if (payload.waitedFor !== true || !hasNextCandidate(payload)) return false;
  const candidates = payload.candidates ?? [];
  const index = Number(payload.candidateIndex || 0);
  const current = candidates[index];
  const next = candidates[index + 1];
  if (!current || !next || current.cameBack || next.cameBack) return false;
  if (candidates.filter((candidate) => candidate.cameBack).length >= MAX_QUICK_SWITCHES) {
    return false;
  }
  return qualityKey(current) === qualityKey(next);
}

// Puts the source that is left behind the others of its quality, ahead of any worse file.
export function askSourceAgainLater<Payload extends Waited>(payload: Payload): Payload {
  const candidates = [...(payload.candidates ?? [])];
  const index = Number(payload.candidateIndex || 0);
  const current = candidates[index];
  if (!current) return payload;
  const quality = qualityKey(current);
  const worse = candidates.findIndex(
    (candidate, place) => place > index && qualityKey(candidate) !== quality,
  );
  candidates.splice(worse < 0 ? candidates.length : worse, 0, { ...current, cameBack: true });
  return { ...payload, candidates };
}

// Measures one window after another, so a source that slows down halfway is noticed as well.
export function measurePace(
  pace: TransferPace | null | undefined,
  transfer: Transfer,
  now: number,
): { pace: TransferPace | null; slow: boolean } {
  const bytes = Number(transfer?.bytesTransferred) || 0;
  const size = Number(transfer?.size) || 0;
  if (bytes <= 0) return { pace: null, slow: false };
  if (!pace || bytes < pace.bytes) return { pace: { at: now, bytes }, slow: false };
  const elapsed = now - pace.at;
  if (elapsed < PACE_WINDOW_MS) return { pace, slow: false };
  const speed = ((bytes - pace.bytes) * 1000) / elapsed;
  const slow =
    speed < SLOW_BYTES_PER_SECOND && size - bytes > Math.max(speed, 1) * SLOW_REMAINING_SECONDS;
  return slow ? { pace, slow } : { pace: { at: now, bytes }, slow };
}
