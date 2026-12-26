import fs from "fs/promises";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { getDownloadClient, getUsenetClient } from "./download/downloadClientSettings.ts";
import { dbOps } from "../db/helpers/index.ts";
import { logger } from "./logger.ts";
import { getReviewMode } from "./trackMatching/postDownloadValidator.ts";
import { pipelinePayloadSchema } from "./pipelinePayloadSchema.ts";
import { armPollSweep, pollParking } from "./downloadPollSweep.ts";
import { downloadPipelineQueue } from "./jobs/queues.ts";
import {
  downloadTracker,
  type DownloadJob,
  type PipelineStep,
} from "./downloadJobs/downloadTracker.ts";
import {
  discardSlskdSearch,
  discardSlskdWork,
  isSlskdBulkPaused,
  processSlskdPipelinePayload,
  resetSlskdBulkBackoff,
  SLSKD_NOT_CONFIGURED_MESSAGE,
} from "./slskdOrchestrator.ts";
import {
  albumGrabJobs,
  blockAlbumGrabSource,
  fallbackAlbumGrabToTracks,
  heldAlbumGrabJobs,
  nextAlbumSource,
  returnUntriedAlbumGrabJobs,
} from "./albumGrab.ts";
import { mapRequest } from "./releaseManifest.ts";
import {
  attemptRelease,
  MAX_RELEASE_WAITS,
  readReleaseManifest,
  RELEASE_WAIT_SECONDS,
  resolveReleaseManifest,
} from "./releaseResolver.ts";
import {
  getAlbumShare,
  getDownloadSourceNotConfiguredMessage,
  isDownloadSourceEnabled,
  isAlbumGrabSource,
  isAlbumGrabSourceId,
  getSourceLabel,
  isAnyDownloadSourceConfigured,
  getNoSourceMessage,
  sourcesFor,
  type SourceOrder,
} from "./downloadSourceService.ts";
import { blockPipelineJobForReview, SEARCH_RESET } from "./pipelineHelpers.ts";
import { isPipelinePayloadActive } from "./downloadJobs/downloadCancellation.ts";
import { deferForInactiveOwner } from "./downloadJobs/playlistOwnerStatus.ts";
import { discardHeldFile } from "./downloadJobs/reviewFiles.ts";
import { processShareDownload } from "./shareLinks/download.ts";
import { processPluginPipelinePayload } from "./plugins/pluginDownloadSource.ts";
import {
  discardSourceWork as discardContractSourceWork,
  isSourceContractStep,
  processSourcePipelinePayload,
  type SourcePayload,
} from "./download/sourcePipeline.ts";
import { contractSource, nativeDownloadSource } from "./download/nativeSources.ts";
import { isNzbSource } from "./usenetClientCommon.ts";
import { removeLegacyUsenetDownload } from "./usenetSource.ts";
import { removeLegacyDeemixDownload } from "./deemixSource.ts";
import { recordTrackJobFailed, recordTrackJobWaiting } from "./aurralHistoryService.ts";
import { SourceBusyError, type DownloadSource } from "./download/downloadSource.ts";
import { finalizeQualityUpgradeFailure } from "./qualityUpgradeOutcome.ts";
import { isReplacementRequest } from "./songReplacement.ts";
import { fillJobFromLibrary } from "./downloadJobs/fileReuse.ts";

// Runs one step of a download job: it picks the next enabled source in
// priority order and hands the step to that source's adapter. Every source
// shares the download-pipeline queue.
const slskdClient = getDownloadClient("slskd");

type SlskdStepPayload = Parameters<typeof processSlskdPipelinePayload>[0];
type SourceError = { source: string; message: string };

export type PipelinePayload = PipelineStep &
  (
    | { source?: null }
    | { source: "share" }
    | { source: "friend-library" }
    | SlskdStepPayload
    | SourcePayload
  ) & {
    exhaustedSources?: string[];
    sourceErrors?: SourceError[];
    releaseWaits?: number | null;
    upgradeWaits?: number;
    busySince?: number | null;
    delaySeconds?: number;
    workerExits?: number;
    parked?: boolean;
    // LOCAL PATCH (source spread): waiting for a source with room, not searching
    waitingForSourceRoom?: boolean;
  };

const removeLegacyDownload = (payload: PipelinePayload) =>
  isNzbSource(payload.source)
    ? removeLegacyUsenetDownload(payload)
    : payload.source === "deemix" && removeLegacyDeemixDownload(payload);

type SourceFields = Partial<
  Pick<
    PipelinePayload,
    | "jobId"
    | "upgrade"
    | "albumGroupJobIds"
    | "manualSelection"
    | "allowedSources"
    | "albumGrab"
    | "albumResearch"
    | "triedSources"
    | "sourceErrors"
    | "exhaustedSources"
  >
>;

export function enqueuePendingJobsWithoutBatch() {
  if (!isAnyDownloadSourceConfigured()) return 0;
  const activePipelineJobIds = new Set(
    downloadPipelineQueue
      .list()
      .flatMap((entry) => [
        entry.payload?.jobId,
        ...(entry.payload?.albumResearch && Array.isArray(entry.payload.albumGroupJobIds)
          ? entry.payload.albumGroupJobIds
          : []),
      ])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );
  let count = 0;
  for (const job of downloadTracker.getByStatus("pending")) {
    const hasProviderSearch = job.slskdBatchId || job.slskdSearchId;
    if (!hasProviderSearch && job.manualReplacementSearch !== true) continue;
    if (activePipelineJobIds.has(job.id)) continue;
    downloadTracker.releaseFromPipeline(job.id);
    // The worker resolves the release of a track that can search by one.
    if (downloadTracker.canSearchByRelease(job)) continue;
    if (downloadTracker.enqueueDownloadPipeline(job.id)) count += 1;
  }
  return count;
}

// A file that reached the Library during the attempt, after the worker's
// check before searching, fills the track instead of a failure.
async function filledFromLibrary(job: DownloadJob) {
  try {
    return await fillJobFromLibrary(job);
  } catch (error) {
    logger.warn("downloads", "Could not check the Library before failing a track", {
      jobId: job.id,
      error: asAppError(error)?.message || String(error),
    });
    return false;
  }
}

export async function failJob(job: DownloadJob, message: string) {
  if (job.upgradeForJobId) {
    await finalizeQualityUpgradeFailure(job, message);
    return;
  }
  if (!(await filledFromLibrary(job))) {
    downloadTracker.setFailed(job.id, message);
    recordTrackJobFailed(job, message);
  }
  try {
    const { downloadWorker } = await import("./downloadJobs/downloadWorker.ts");
    downloadWorker.wake(0);
    await downloadWorker.checkPlaylistComplete(job.playlistId || job.playlistType);
  } catch (error) {
    const failure = asAppError(error);
    logger.warn("downloads", "Failed to run post-failure playlist checks", {
      jobId: job.id,
      error: failure?.message || String(error),
    });
  }
}

// A held file goes to review only when no source verifies a file. It is
// removed when another file is imported or the job ends another way. A
// track denied in review can try its release again.
async function parkHeldForReview(payload: PipelinePayload, job: DownloadJob | null | undefined) {
  const held = payload.heldForReview;
  if (!job || !held?.sourcePath) return false;
  if (!(await fs.stat(held.sourcePath).catch(() => null))?.isFile()) return false;
  downloadTracker.updateDownloadMetadata(job.id, held.metadata || {});
  const parked = blockPipelineJobForReview({
    downloadTracker,
    job: downloadTracker.getJob(job.id) ?? job,
    validation: { blocked: true, reason: held.reason },
    sourcePath: held.sourcePath,
  });
  if (parked) downloadTracker.setAlbumGrabAttempted(job.id, false);
  // LOCAL PATCH (automatic review): the held file was the job's best
  // candidate; the rules decide it now instead of a person.
  if (parked && getReviewMode() === "auto") {
    setTimeout(() => {
      void import("./downloadJobs/blockedJobReview.ts")
        .then(({ autoResolveBlockedJob }) => autoResolveBlockedJob(job.id))
        .catch((error) =>
          logger.warn("downloads", "Automatic review failed", {
            jobId: job.id,
            reason: asAppError(error)?.message,
          }),
        );
    }, 0);
  }
  return parked;
}

const keepHeldForReview = (payload: PipelinePayload | null | undefined) =>
  payload?.heldForReview &&
  isPipelinePayloadActive(payload) &&
  downloadTracker.keepHeldForReview(payload.jobId, payload.heldForReview);

// A step that ends leaves a file the job still keeps, as when the job went
// back to wait for its next attempt.
async function discardHeldForReview(payload: PipelinePayload) {
  const held = payload.heldForReview;
  if (!held?.sourcePath) return;
  const job = downloadTracker.getJob(payload.jobId);
  if (job?.stagingPath === held.sourcePath || job?.heldForReview?.sourcePath === held.sourcePath)
    return;
  await discardHeldFile(payload.jobId, held);
}

const sourceOrder = (payload: SourceFields): SourceOrder =>
  payload.albumResearch ||
  (payload.jobId && downloadTracker.getJob(payload.jobId)?.requestKind === "album") ||
  (payload.albumGrab === true &&
    payload.upgrade === true &&
    (payload.albumGroupJobIds?.length ?? 0) > 1)
    ? "album"
    : "track";

function eligiblePipelineSources(payload: PipelinePayload) {
  const allowedSources = Array.isArray(payload.allowedSources)
    ? new Set(payload.allowedSources)
    : null;
  const job = payload.jobId ? downloadTracker.getJob(payload.jobId) : null;
  const eligible = sourcesFor(job, sourceOrder(payload)).filter(
    (source) =>
      (!allowedSources || allowedSources.has(source.id)) &&
      (payload.albumGrab !== true || isAlbumGrabSource(source)),
  );
  if (!job || !downloadTracker.isDirectRequest(job)) return eligible;
  // LOCAL PATCH (song first): a person's single song asks Usenet, which searches
  // for whole releases, only after the sources that look for the song itself.
  return [
    ...eligible.filter((source) => source.id !== "usenet"),
    ...eligible.filter((source) => source.id === "usenet"),
  ];
}

// Whether another source can still take this step's work after its current one.
function hasSourceAfter(payload: PipelinePayload) {
  if (payload.manualSelection === true) return false;
  const tried = new Set([...(payload.triedSources ?? []), payload.source || "slskd"]);
  return eligiblePipelineSources(payload).some((source) => !tried.has(source.id));
}

export function buildNextSourcePayload(
  payload: PipelinePayload,
  failedSource: string | null = null,
  reason: string | null = null,
): PipelinePayload | null {
  if (payload.manualSelection === true) return null;
  const sources = eligiblePipelineSources(payload);
  if (sources.length === 0) return null;
  const tried = new Set(Array.isArray(payload.triedSources) ? payload.triedSources : []);
  const sourceErrors = Array.isArray(payload.sourceErrors) ? [...payload.sourceErrors] : [];
  if (failedSource) {
    tried.add(failedSource);
    if (reason) {
      sourceErrors.push({
        source: failedSource,
        message: String(reason).trim(),
      });
    }
  }
  const exhausted = new Set(
    Array.isArray(payload.exhaustedSources) ? payload.exhaustedSources : [],
  );
  const untried = sources.filter((source) => !tried.has(source.id));
  const fresh = untried.filter((source) => !exhausted.has(source.id));
  const ordered = [...fresh, ...untried.filter((source) => exhausted.has(source.id))];
  if (ordered.length === 0) return null;
  const step = { ...payload, ...sourceSearchReset(), triedSources: [...tried], sourceErrors };
  // LOCAL PATCH (source spread): a source at its job limit is passed over
  // for the next one; when every remaining source is full, the step waits.
  const withRoom = ordered.filter((source) => sourceHasRoom(source.id, payload.jobId));
  if (withRoom.length === 0) {
    if (payload.delaySeconds !== SOURCE_FULL_WAIT_SECONDS)
      logger.info("downloads", "Every remaining download source is at its job limit; waiting", {
        jobId: payload.jobId,
        sources: ordered.map((source) => source.id),
      });
    if (payload.jobId) pickedSources.delete(payload.jobId);
    return {
      ...step,
      source: null,
      delaySeconds: SOURCE_FULL_WAIT_SECONDS,
      waitingForSourceRoom: true,
    };
  }
  // Only the first source of a new album download rotates; after it misses, the album falls back
  // in priority order.
  const spread =
    payload?.albumGrab === true && payload.upgrade !== true && tried.size === 0
      ? pickAlbumShareSource(
          withRoom.filter((source) => !exhausted.has(source.id)).map((source) => source.id),
        )
      : null;
  const next = withRoom.find((source) => source.id === spread) ?? withRoom[0]!;
  if (payload.jobId) pickedSources.set(payload.jobId, next.id);
  return {
    ...step,
    source: next.id,
    waitingForSourceRoom: false,
    // A step that waited for room searches as soon as it has a source.
    ...(!payload.source && { delaySeconds: 0 }),
  };
}

// LOCAL PATCH (2026-11-24, source spread): per-source limits in integration
// settings (integrations.<slskd|sabnzbd|nzbget>):
// - maxJobs: at most this many pipeline steps use the source at once
//   (unset or 0: no limit);
// - maxSearches: concurrent Soulseek searches (default DEFAULT_SLSKD_SEARCHES).
const SOURCE_FULL_WAIT_SECONDS = 30;

function sourceIntegration(id: string): Record<string, unknown> {
  const key = id === "usenet" ? getUsenetClient().key : id;
  const integrations = (dbOps.getSettings()?.integrations || {}) as Record<string, unknown>;
  const entry = integrations[key];
  return entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
}

function sourceNumber(id: string, field: "maxJobs" | "maxSearches") {
  const parsed = Number(sourceIntegration(id)[field]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

// The Soulseek network rate-limits searches, so at most this many Soulseek
// searches run at once (integrations.slskd.maxSearches, default 2). The limit
// is checked here, when a step picks its source, so jobs keep starting on
// other sources while Soulseek is busy.
export const DEFAULT_SLSKD_SEARCHES = 2;
export const slskdSearchLimit = () =>
  sourceNumber("slskd", "maxSearches") || DEFAULT_SLSKD_SEARCHES;

// A step with no source picks one and runs it at once (processSourcePayload),
// while its stored payload still says source null until the step returns.
// Steps picking at the same moment would each see the source free, so the
// source last handed to each job is remembered and counted for a stored step
// without a source. A job that leaves the queue is forgotten.
const pickedSources = new Map<string, string>();

// LOCAL PATCH (usenet loop): a step on a Usenet source that has handed
// nothing to a download client (no client id on its job) keeps its job slot
// only for NO_CLIENT_SLOT_MS. Past that it no longer counts against the
// source's maxJobs, so steps stuck searching or re-trying releases cannot
// hold every slot while nothing downloads.
export const NO_CLIENT_SLOT_MS = 10 * 60 * 1000;
const NZB_SOURCE_IDS = new Set(["usenet"]);
const noClientSince = new Map<string, number>();

function slotExpired(jobId: string | null, source: string | undefined, now: number) {
  if (!jobId || !source || !NZB_SOURCE_IDS.has(source)) return false;
  const job = downloadTracker.getJob(jobId);
  if (!job || job.downloadClientId) {
    noClientSince.delete(jobId);
    return false;
  }
  const since = noClientSince.get(jobId) ?? now;
  noClientSince.set(jobId, since);
  return now - since > NO_CLIENT_SLOT_MS;
}

function sourceSteps(exceptJobId: string | null) {
  // A sweep only looks at a source's transfers; it is not a job on the source.
  const steps = downloadPipelineQueue.list().flatMap(({ payload }) => {
    if (payload?.phase === "sweep") return [];
    const jobId = typeof payload?.jobId === "string" ? payload.jobId : null;
    return [{ jobId, phase: payload?.phase, stored: payload?.source }];
  });
  const queued = new Set(steps.map((step) => step.jobId));
  for (const jobId of pickedSources.keys()) if (!queued.has(jobId)) pickedSources.delete(jobId);
  for (const jobId of noClientSince.keys()) if (!queued.has(jobId)) noClientSince.delete(jobId);
  const now = Date.now();
  return steps
    .filter((step) => step.jobId !== exceptJobId)
    .map((step) => ({
      jobId: step.jobId,
      phase: step.phase,
      source:
        (typeof step.stored === "string" ? step.stored : "") ||
        (step.jobId ? pickedSources.get(step.jobId) : undefined),
    }))
    .filter((step) => !slotExpired(step.jobId, step.source, now));
}

const countSlskdSearches = (exceptJobId: string | null) =>
  sourceSteps(exceptJobId).filter((step) => step.phase === "search" && step.source === "slskd")
    .length;

// Pipeline steps another job has on this source: searching, downloading or polling.
export function countSourceJobs(source: string, exceptJobId: string | null = null) {
  return sourceSteps(exceptJobId).filter((step) => step.source === source).length;
}

// LOCAL PATCH (person's request): a request a person made may go this far past the source
// limits, so bulk work waiting for a source cannot keep it waiting too.
export const USER_REQUEST_EXTRA_ROOM = 2;

const isPersonsRequest = (jobId: string | null | undefined) =>
  Boolean(jobId && downloadTracker.isUserRequest(downloadTracker.getJob(jobId))) ||
  isReplacementRequest(jobId);

function sourceHasRoom(source: string, jobId: string | null | undefined) {
  const person = isPersonsRequest(jobId);
  if (source === "slskd" && !person && isSlskdBulkPaused()) return false;
  const extra = person ? USER_REQUEST_EXTRA_ROOM : 0;
  if (source === "slskd" && countSlskdSearches(jobId ?? null) >= slskdSearchLimit() + extra)
    return false;
  // LOCAL PATCH (direct requests): a person's single song is not held back by
  // the job limit that spreads bulk work over the sources.
  if (jobId && downloadTracker.isDirectRequest(downloadTracker.getJob(jobId))) return true;
  const max = sourceNumber(source, "maxJobs");
  return max === 0 || countSourceJobs(source, jobId ?? null) < max + extra;
}

export const resetSourceSpread = () => {
  resetAlbumShareRotation();
  resetSlskdBulkBackoff();
  pickedSources.clear();
  noClientSince.clear();
};

// Bulk album requests all start with the top-ranked album source, so one service carries the whole
// backlog. A source with `albumShare` set in its integration settings (a whole number, 1 and up)
// takes that share of the first-source picks among the sources that have one, by smooth weighted
// round-robin. With fewer than two such sources, the order is plain priority.
const albumShareCredit = new Map<string, number>();

export function pickAlbumShareSource(ids: string[]) {
  const weighted = ids
    .map((id) => ({ id, share: getAlbumShare(id) }))
    .filter((entry) => entry.share > 0);
  if (weighted.length < 2) return null;
  const total = weighted.reduce((sum, entry) => sum + entry.share, 0);
  let best = { id: weighted[0]!.id, credit: -Infinity };
  for (const { id, share } of weighted) {
    const credit = (albumShareCredit.get(id) ?? 0) + share;
    albumShareCredit.set(id, credit);
    if (credit > best.credit) best = { id, credit };
  }
  albumShareCredit.set(best.id, best.credit - total);
  return best.id;
}

export const resetAlbumShareRotation = () => albumShareCredit.clear();

const sourceSearchReset = () => ({
  ...SEARCH_RESET,
  phase: "search",
  // a step set up for a new search is searching, whatever the last one did
  waitingForSourceRoom: false,
  searchId: null,
  searchIds: [],
  candidates: [],
  candidate: null,
  candidateIndex: 0,
  candidateRetryCounts: {},
  pollAttempts: 0,
  batchId: null,
  legacyTransfer: null,
  queueUuid: null,
  queueUuids: null,
  pendingId: null,
  downloadedPath: null,
  nzbId: null,
  workerExits: 0,
});

// A track request whose quick search imported nothing tries its release
// next, keeping a file held for review. While the release cannot be read,
// the step waits with that file and then looks again, as an album download
// does, without taking a search slot. After the last wait it searches for
// the track.
async function searchByReleaseAfterQuickSearch(
  payload: PipelinePayload,
  job: DownloadJob,
  message: string | null,
) {
  const failed = payload.source;
  pickedSources.delete(job.id);
  const searched = {
    ...payload,
    ...sourceSearchReset(),
    source: null,
    triedSources: [
      ...new Set(
        [...(payload.triedSources || []), failed].filter((value): value is string =>
          Boolean(value),
        ),
      ),
    ],
    sourceErrors: [
      ...(payload.sourceErrors || []),
      ...(failed && message ? [{ source: failed, message: String(message).trim() }] : []),
    ],
  };
  const { manifest, unreachable } = await readReleaseManifest(job.albumMbid, job.releaseMbid);
  if (!isPipelinePayloadActive(payload)) return null;
  const waits = Number(payload.releaseWaits) || 0;
  if (unreachable && waits < MAX_RELEASE_WAITS) {
    if (waits === 0)
      logger.warn("downloads", "Waiting for the release of a track after its quick search", {
        jobId: job.id,
      });
    return {
      ...searched,
      phase: "release",
      releaseWaits: waits + 1,
      delaySeconds: RELEASE_WAIT_SECONDS,
    };
  }
  const next = {
    ...searched,
    quickSearch: false,
    allowedSources: null,
    releaseWaits: null,
    delaySeconds: 0,
  };
  return downloadTracker.searchByReleaseAfterQuickSearch(next, manifest) || next;
}

function summarizeSourceErrors(
  payload: Pick<PipelinePayload, "sourceErrors" | "source"> | null | undefined,
  message: string,
) {
  const errors = Array.isArray(payload?.sourceErrors) ? [...payload.sourceErrors] : [];
  const source = String(payload?.source || "").trim();
  if (source && message) {
    errors.push({ source, message: String(message || "").trim() });
  }
  const summary = errors
    .map((entry) => {
      const label = getSourceLabel(entry.source);
      const entryMessage = String(entry.message || "").trim();
      return entryMessage ? `${label}: ${entryMessage}` : label;
    })
    .filter(Boolean)
    .join("; ");
  return summary || message;
}

async function failOrTryNextSource(
  payload: PipelinePayload,
  sourceJob: { id: string },
  message: string,
  logDetails: object = {},
) {
  const job = downloadTracker.getJob(sourceJob.id);
  if (!job) return null;
  if (payload.quickSearch === true && payload.source)
    downloadTracker.recordQuickSearched(job.id, payload.source);
  const nextPayload = buildNextSourcePayload(payload, payload.source || "slskd", message);
  if (nextPayload) {
    logger.info("downloads", "Trying next download source", {
      jobId: job.id,
      failedSource: payload.source || "slskd",
      nextSource: nextPayload.source,
      reason: message,
      ...logDetails,
    });
    downloadTracker.clearSlskdDispatched(job.id);
    return nextPayload;
  }
  pickedSources.delete(job.id);
  if (payload.albumGrab === true) {
    return fallbackAlbumGrabToTracks(payload, summarizeSourceErrors(payload, message));
  }
  if (payload.quickSearch === true) return searchByReleaseAfterQuickSearch(payload, job, message);
  if (await parkHeldForReview(payload, job)) return null;
  await failJob(job, summarizeSourceErrors(payload, message));
  return null;
}

function scheduleBusyWaitStep(
  payload: PipelinePayload,
  next: PipelinePayload,
  job: DownloadJob,
  sourceId: string,
  error: SourceBusyError,
  since: number,
): PipelinePayload {
  if (!payload.busySince) {
    logger.info("downloads", "Waiting for a busy download source", {
      jobId: job.id,
      source: sourceId,
      reason: error.message,
    });
  }
  recordTrackJobWaiting(job, `${error.message}. Aurral continues by itself.`);
  const phase = next.phase === "search" && next.triedSources?.length ? "waiting" : next.phase;
  return {
    ...next,
    phase,
    busySince: since,
    delaySeconds: Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000)),
  };
}

// A source that asks for a break, like YouTube at its hourly limit, is tried
// after every other source and then waited for. A track that only this source
// can find keeps its search slot, so a long queue pauses instead of every
// track in it waiting at once.
async function waitForBusySource(
  payload: PipelinePayload,
  source: DownloadSource,
  error: SourceBusyError,
) {
  await discardSourceWork(payload);
  const job = downloadTracker.getJob(payload.jobId);
  if (!job || !isPipelinePayloadActive(payload)) return null;
  const exhausted = {
    ...payload,
    exhaustedSources: [...new Set([...(payload.exhaustedSources ?? []), source.id])],
  };
  const next =
    payload.manualSelection === true ? exhausted : buildNextSourcePayload(exhausted, null, null);
  if (next && next.source !== source.id) {
    logger.info("downloads", "Trying next download source", {
      jobId: job.id,
      busySource: source.id,
      nextSource: next.source,
      reason: error.message,
    });
    downloadTracker.clearSlskdDispatched(job.id);
    return next;
  }
  if (payload.quickSearch === true) {
    return searchByReleaseAfterQuickSearch({ ...exhausted, source: null }, job, null);
  }
  const since = payload.busySince || Date.now();
  if (!next || Date.now() - since >= error.waitLimitMs) {
    return failOrTryNextSource(
      { ...payload, busySince: null },
      job,
      `${error.message}. Aurral stopped waiting after ${error.waitLimitMs / 60_000} minutes`,
    );
  }
  return scheduleBusyWaitStep(payload, next, job, source.id, error, since);
}

// An album step that failed on every retry removes its work, blocks a
// release it already downloaded, and moves to the next album source. Once
// none is left, its tracks start again untried after any fresh work, since
// most such failures are a passing outage. After the last of those
// attempts, each searches for its track, trying the failed sources last.
async function moveOnFromFailedAlbumStep(failed: PipelinePayload, message: string) {
  const payload = {
    ...failed,
    exhaustedSources: [
      ...new Set(
        [...(failed.exhaustedSources || []), failed.source].filter((value): value is string =>
          Boolean(value),
        ),
      ),
    ],
  };
  await discardSourceWork(payload);
  if (payload.phase === "finalize") blockAlbumGrabSource(payload, albumGrabJobs(payload));
  const next = await nextAlbumSource(payload, message);
  if (next) return next;
  const held = heldAlbumGrabJobs(payload);
  const failures = Math.max(
    0,
    ...held.map((job) => downloadTracker.recordAlbumGrabFailure(job.id)),
  );
  if (
    payload.albumResearch ||
    payload.manualSelection === true ||
    failures >= MAX_FAILED_ALBUM_ATTEMPTS
  ) {
    return fallbackAlbumGrabToTracks(payload, summarizeSourceErrors(payload, message));
  }
  await returnUntriedAlbumGrabJobs(payload, held, `${ALBUM_GRAB_FAILED_REASON}: ${message}`, {
    retry: true,
  });
  return null;
}

export async function failPipelineJob(failed: PipelinePayload, message: string) {
  const jobId = failed.jobId;
  if (!jobId) return null;
  keepHeldForReview(failed);
  const next = await failPipelineStep(failed, message);
  keepHeldForReview(next);
  return next;
}

async function failAlbumGrabStep(payload: PipelinePayload, message: string) {
  const next = isPipelinePayloadActive(payload)
    ? await moveOnFromFailedAlbumStep(payload, message)
    : null;
  if (!next) {
    await settleDroppedAlbumGrab(payload, null, `${ALBUM_GRAB_FAILED_REASON}: ${message}`);
  }
  if (next?.jobId !== payload.jobId) await discardHeldForReview(payload);
  return next;
}

async function failSingleTrackStep(payload: PipelinePayload, job: DownloadJob, message: string) {
  if (payload.manualSelection !== true && payload.phase !== "finalize") {
    const next = await failOrTryNextSource(payload, job, message);
    if (next) {
      await discardSourceWork(payload);
      return next;
    }
  } else if (!(await parkHeldForReview(payload, job))) {
    await failJob(job, message);
  }
  await discardHeldForReview(payload);
  return null;
}

async function failPipelineStep(failed: PipelinePayload, message: string) {
  const jobId = failed.jobId;
  const payload = failed.source
    ? failed
    : { ...failed, source: buildNextSourcePayload(failed)?.source ?? null };
  if (payload.albumGrab === true) return failAlbumGrabStep(payload, message);
  const job = isPipelinePayloadActive(payload) ? downloadTracker.getJob(jobId) : null;
  if (job?.status === "downloading" || job?.status === "pending") {
    return failSingleTrackStep(payload, job, message);
  }
  await discardHeldForReview(payload);
  return null;
}

const ALBUM_GRAB_ENDED_REASON = "The album download ended before this track was imported";
const ALBUM_GRAB_FAILED_REASON = "The album download failed and will start again";
const MAX_FAILED_ALBUM_ATTEMPTS = 3;
const NO_ALBUM_SOURCE_REASON = "No album download source is enabled; searching for the track";
const UPGRADE_WAIT_SECONDS = 60;
const MAX_WORKER_EXITS = 2;
const WORKER_EXITS_REASON = "The download worker stopped twice while working on this track";

// Pins an attempt past its search, and the tracks it holds, to the release
// its leading track resolves to now, or to none.
async function repinAlbumAttempt(payload: PipelinePayload) {
  const jobs = albumGrabJobs(payload);
  const leader = jobs.find((job) => job.id === payload.jobId);
  if (!leader) return null;
  const release = await resolveReleaseManifest(leader);
  if (!isPipelinePayloadActive(payload)) return null;
  if (release) downloadTracker.pinRelease(release, mapRequest(release, jobs).wanted);
  return { ...payload, releaseMbid: release?.releaseMbid || null };
}

// An album download past its search is sorted by its release, so it never
// ends on metadata that is briefly unreachable. A release MusicBrainz no
// longer lists, as after a merge, is chosen again; otherwise the download
// waits. An attempt queued before attempts named their release is adopted
// the same way. After the last wait it finishes without a release.
async function awaitAttemptRelease(payload: PipelinePayload) {
  const waits = Number(payload.releaseWaits) || 0;
  if (waits >= MAX_RELEASE_WAITS)
    return { ...payload, releaseMbid: null, releaseWaits: null, delaySeconds: 0 };
  const repinned = await repinAlbumAttempt(payload);
  if (!repinned) return null;
  if (repinned.releaseMbid) return { ...repinned, releaseWaits: null, delaySeconds: 0 };
  if (waits === 0) {
    logger.warn("downloads", "Waiting for the release of an album download", {
      jobId: payload.jobId,
      releaseMbid: payload.releaseMbid ?? null,
    });
  }
  return { ...payload, releaseWaits: waits + 1, delaySeconds: RELEASE_WAIT_SECONDS };
}

async function discardSourceWork(payload: PipelinePayload) {
  if (isSourceContractStep(payload)) {
    const native = nativeDownloadSource(payload.source);
    if (native) await discardContractSourceWork(payload, native);
  } else if (payload.source === "slskd") await discardSlskdWork(payload);
}

// An attempt that ends while it still holds tracks was dropped before its
// source judged the release: its leading track stopped or was cancelled, the
// release could not be read when it searched, or its step kept failing. The
// tracks start again untried, and the source removes the work it started
// unless a cancellation already did.
export async function settleDroppedAlbumGrab(
  payload: unknown,
  nextPayload: PipelinePayload | null = null,
  reason = ALBUM_GRAB_ENDED_REASON,
) {
  if (
    !v.is(pipelinePayloadSchema, payload) ||
    payload.albumGrab !== true ||
    (nextPayload?.albumGrab === true && isPipelinePayloadActive(nextPayload))
  )
    return;
  const held = heldAlbumGrabJobs(payload).filter((job) => job.id !== nextPayload?.jobId);
  if (held.length === 0) return;
  if (isPipelinePayloadActive(payload)) await discardSourceWork(payload);
  await returnUntriedAlbumGrabJobs(payload, held, reason);
}

export async function processPipelinePayload(payload: PipelinePayload) {
  if (!payload.phase || !payload.jobId) {
    throw new Error("Invalid pipeline payload");
  }
  keepHeldForReview(payload);
  const nextPayload = await processSourcePayload(payload);
  keepHeldForReview(nextPayload);
  await settleDroppedAlbumGrab(payload, nextPayload);
  if (nextPayload?.jobId !== payload.jobId) await discardHeldForReview(payload);
  return nextPayload;
}

async function cleanupInactivePipelinePayload(payload: PipelinePayload) {
  await discardSlskdSearch(payload);
  // An import that stopped after its leading track landed runs again with no
  // attempt left to import for, so it only lets go of its download.
  const source = contractSource(payload.source);
  if (
    source &&
    payload.albumGrab === true &&
    payload.phase === "finalize" &&
    downloadTracker.getJob(payload.jobId)?.status === "done"
  ) {
    await discardContractSourceWork(payload, source, { imported: true });
  }
  return null;
}

function deferAlbumUpgradeIfAhead(payload: PipelinePayload): PipelinePayload | null {
  if (
    payload.albumGrab !== true ||
    payload.upgrade !== true ||
    (payload.phase !== "search" && payload.phase !== "waiting")
  ) {
    return null;
  }
  const waits = Number(payload.upgradeWaits) || 0;
  if (waits >= MAX_RELEASE_WAITS || !downloadTracker.upgradeAttemptAhead(payload)) return null;
  return {
    ...payload,
    phase: "waiting",
    upgradeWaits: waits + 1,
    delaySeconds: UPGRADE_WAIT_SECONDS,
  };
}

async function assignInitialPipelineSource(
  payload: PipelinePayload,
  currentJob: DownloadJob | null,
): Promise<PipelinePayload | null> {
  const nextPayload = buildNextSourcePayload(payload, null, null);
  // Every remaining source is at its job limit: the step waits its turn.
  if (nextPayload && !nextPayload.source) return nextPayload;
  if (!nextPayload && payload.albumGrab === true) {
    const next = await fallbackAlbumGrabToTracks(payload, NO_ALBUM_SOURCE_REASON);
    return next ? processSourcePayload(next) : null;
  }
  if (!nextPayload && payload.quickSearch === true && currentJob) {
    const released = await searchByReleaseAfterQuickSearch(payload, currentJob, null);
    return released?.quickSearch === false ? processSourcePayload(released) : released;
  }
  if (!nextPayload) {
    const job = downloadTracker.getJob(payload.jobId);
    if (job) await failJob(job, getNoSourceMessage(job));
    return null;
  }
  return processSourcePayload({ ...nextPayload, workerExits: payload.workerExits });
}

async function resolveAlbumGrabReleaseStep(
  payload: PipelinePayload,
  currentJob: DownloadJob | null,
): Promise<
  { done: true; result: PipelinePayload | null } | { done: false; payload: PipelinePayload }
> {
  if (
    payload.albumGrab !== true ||
    !currentJob ||
    (payload.phase !== "search" && payload.phase !== "finalize")
  ) {
    return { done: false, payload };
  }
  if (await attemptRelease(payload, currentJob)) {
    const cleared = payload.releaseWaits
      ? { ...payload, releaseWaits: null, delaySeconds: 0 }
      : payload;
    return { done: false, payload: cleared };
  }
  if (payload.phase === "search") return { done: true, result: null };
  if (payload.releaseMbid) return { done: true, result: await awaitAttemptRelease(payload) };
  return { done: false, payload };
}

async function dispatchContractSourceStep(
  payload: Parameters<typeof processSourcePipelinePayload>[0],
): Promise<PipelinePayload | null> {
  if (await removeLegacyDownload(payload)) {
    return { ...payload, ...sourceSearchReset(), source: payload.source };
  }
  const native = nativeDownloadSource(payload.source);
  if (!native) return processPluginPipelinePayload(payload, { failOrTryNextSource });
  if (!isDownloadSourceEnabled(native.id)) {
    const job = downloadTracker.getJob(payload.jobId);
    return job
      ? failOrTryNextSource(payload, job, `${getSourceLabel(native.id)} is not configured`)
      : null;
  }
  try {
    return await processSourcePipelinePayload(payload, native, { failOrTryNextSource });
  } catch (error) {
    if (error instanceof SourceBusyError) return waitForBusySource(payload, native, error);
    throw error;
  }
}

async function dispatchAssignedPipelineSource(
  payload: PipelinePayload,
): Promise<PipelinePayload | null> {
  if (payload.albumGrab === true && payload.source && !isAlbumGrabSourceId(payload.source)) {
    const job = downloadTracker.getJob(payload.jobId);
    return job
      ? failOrTryNextSource(
          payload,
          job,
          `${getSourceLabel(payload.source)} cannot download a release`,
        )
      : null;
  }
  if (isSourceContractStep(payload)) return dispatchContractSourceStep(payload);
  if (payload.source !== "slskd") {
    const job = downloadTracker.getJob(payload.jobId);
    return job
      ? failOrTryNextSource(payload, job, `Unknown download source: ${payload.source}`)
      : null;
  }
  if (!slskdClient.isConfigured() || !isDownloadSourceEnabled("slskd")) {
    const job = downloadTracker.getJob(payload.jobId);
    return job ? failOrTryNextSource(payload, job, SLSKD_NOT_CONFIGURED_MESSAGE) : null;
  }
  return processSlskdPipelinePayload(payload, { failOrTryNextSource, hasSourceAfter });
}

async function processSpecialSourcePayload(
  payload: PipelinePayload,
): Promise<{ handled: true; result: PipelinePayload | null } | { handled: false }> {
  if (payload.source === "share") {
    return { handled: true, result: await processShareDownload(payload) };
  }
  if (payload.source === "friend-library") {
    const { processFriendLibraryDownload } = await import("./friendLibraries/friendCopy.ts");
    return { handled: true, result: await processFriendLibraryDownload(payload) };
  }
  if (!isAnyDownloadSourceConfigured()) {
    const job = downloadTracker.getJob(payload.jobId);
    if (job) await failJob(job, getDownloadSourceNotConfiguredMessage());
    return { handled: true, result: null };
  }
  return { handled: false };
}

function normalizeActivePipelinePayload(payload: PipelinePayload): PipelinePayload {
  let next =
    payload.phase === "waiting" ? { ...payload, phase: "search", delaySeconds: 0 } : payload;
  if (next.busySince) next = { ...next, delaySeconds: 0 };
  return next;
}

async function handleMissingAlbumReleaseMbid(
  payload: PipelinePayload,
): Promise<{ handled: true; result: PipelinePayload | null } | { handled: false }> {
  if (payload.albumGrab !== true || payload.releaseMbid !== undefined) return { handled: false };
  return {
    handled: true,
    result: payload.phase === "search" ? null : await awaitAttemptRelease(payload),
  };
}

async function processSourcePayload(payload: PipelinePayload): Promise<PipelinePayload | null> {
  if (!isPipelinePayloadActive(payload)) return cleanupInactivePipelinePayload(payload);
  if ((payload.workerExits ?? 0) >= MAX_WORKER_EXITS) {
    logger.warn("downloads", WORKER_EXITS_REASON, {
      jobId: payload.jobId,
      source: payload.source ?? null,
      phase: payload.phase,
    });
    return failPipelineStep(payload, WORKER_EXITS_REASON);
  }
  const currentJob = downloadTracker.getJob(payload.jobId);
  const inactiveOwner = deferForInactiveOwner(payload, currentJob);
  if (inactiveOwner) return inactiveOwner;
  const special = await processSpecialSourcePayload(payload);
  if (special.handled) return special.result;
  const missingRelease = await handleMissingAlbumReleaseMbid(payload);
  if (missingRelease.handled) return missingRelease.result;
  const deferredUpgrade = deferAlbumUpgradeIfAhead(payload);
  if (deferredUpgrade) return deferredUpgrade;
  const activePayload = normalizeActivePipelinePayload(payload);
  if (!activePayload.source) return assignInitialPipelineSource(activePayload, currentJob);
  const releaseCheck = await resolveAlbumGrabReleaseStep(activePayload, currentJob);
  if (releaseCheck.done) return releaseCheck.result;
  return dispatchAssignedPipelineSource(releaseCheck.payload);
}

export async function continuePipeline(payload: PipelinePayload | null | undefined) {
  if (!payload) return;
  if (!isPipelinePayloadActive(payload)) return;
  const parking = pollParking(payload);
  if (parking) {
    downloadPipelineQueue.enqueue({ ...payload, parked: true }, { runAt: parking.runAt });
    armPollSweep(parking.source);
    return;
  }
  const { parked: _parked, ...step } = payload;
  downloadPipelineQueue.enqueue(step, { delayMs: Number(payload.delaySeconds || 0) * 1000 });
}
