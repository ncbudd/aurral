import { asAppError } from "../../lib/errors.ts";
import { createJobWorker } from "./jobs/worker.ts";
import { downloadPipelineQueue, setPersonRequestCheck } from "./jobs/queues.ts";
import {
  continuePipeline,
  processPipelinePayload,
  enqueuePendingJobsWithoutBatch,
  failPipelineJob,
  pipelinePayloadSchema,
  type PipelinePayload,
} from "./downloadPipeline.ts";
import { isPipelinePayloadActive } from "./downloadJobs/downloadCancellation.ts";
import { isAnyDownloadSourceConfigured } from "./downloadSourceService.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";
import { recordAlbumGrabQueued, recordAlbumGrabPhase } from "./albumGrabActivity.ts";
import { downloadTracker } from "./downloadJobs/downloadTracker.ts";
import { hasShareDownloads } from "./shareLinks/downloadStore.ts";
import { withDownloadPayloadMutation } from "./downloadJobs/downloadOwnership.ts";
import { outsideDownloadLocks } from "./downloadJobs/downloadLocks.ts";

interface PipelineDependencies {
  processPipelinePayload?: typeof processPipelinePayload;
  continuePipeline?: typeof continuePipeline;
  failPipelineJob?: typeof failPipelineJob;
}

async function processLockedPipelineJob(
  payload: PipelinePayload,
  dependencies: PipelineDependencies = {},
) {
  const processPayload = dependencies.processPipelinePayload || processPipelinePayload;
  const continuePayload = dependencies.continuePipeline || continuePipeline;
  const failPayload = dependencies.failPipelineJob || failPipelineJob;
  try {
    if (payload?.albumGrab === true && isPipelinePayloadActive(payload)) {
      const memberIds =
        Array.isArray(payload.albumGroupJobIds) && payload.albumGroupJobIds.length
          ? payload.albumGroupJobIds
          : [payload.jobId];
      recordAlbumGrabQueued(payload, [...downloadTracker.getJobs(memberIds).values()]);
      recordAlbumGrabPhase(payload);
    }
    const nextPayload = await processPayload(payload);
    if (nextPayload?.albumGrab === true) recordAlbumGrabPhase(nextPayload);
    await continuePayload(nextPayload);
  } catch (error) {
    if (payload?.manualSelection !== true) throw error;
    const message = safeLogDiagnostic(error) || "Manual download failed";
    logger.error("manual-search", "Selected manual download failed", {
      jobId: payload?.jobId || null,
      source: payload?.source || null,
      reason: message,
    });
    await failPayload(payload, message);
  }
}

export function processPipelineJob(
  payload: PipelinePayload,
  dependencies: PipelineDependencies = {},
) {
  return withDownloadPayloadMutation(payload, (current) =>
    processLockedPipelineJob(current, dependencies),
  );
}

// Pipeline steps mostly wait on slskd, Prowlarr and the download clients. One step at a time
// made every step wait behind the slow ones (a Usenet search takes 10 s or more), so a step
// that was due in a second ran a minute or two late with a hundred jobs queued.
const DEFAULT_PIPELINE_CONCURRENCY = 4;
export function pipelineConcurrency(raw: string | undefined = process.env.AURRAL_PIPELINE_CONCURRENCY) {
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) && value >= 1 ? Math.min(value, 12) : DEFAULT_PIPELINE_CONCURRENCY;
}

setPersonRequestCheck((jobId) => downloadTracker.isUserRequest(downloadTracker.getJob(jobId)));

const {
  start,
  stop: stopDownloadPipelineWorker,
  isRunning: isDownloadPipelineWorkerRunning,
} = createJobWorker(downloadPipelineQueue, {
  schema: pipelinePayloadSchema,
  concurrency: pipelineConcurrency(),
  shouldRestart: () => isAnyDownloadSourceConfigured() || hasShareDownloads(),
  onStart() {
    if (!isAnyDownloadSourceConfigured() && !hasShareDownloads()) return false;
    console.log("[pipeline] worker starting");
    enqueuePendingJobsWithoutBatch();
    return true;
  },
  processJob: (payload) => processPipelineJob(payload),
  onFinalFailure(job, error) {
    const failure = asAppError(error);
    const message = failure?.message || String(error);
    console.error("[downloadPipelineWorker] pipeline job failed:", {
      jobId: job.payload?.jobId || null,
      phase: job.payload?.phase || null,
      candidateIndex: job.payload?.candidateIndex ?? null,
      message,
      stack: failure?.stack || null,
    });
    const failed: PipelinePayload = job.payload;
    return withDownloadPayloadMutation(failed, async (current) =>
      continuePipeline(await failPipelineJob(current, message)),
    );
  },
});

const startDownloadPipelineWorker = () => outsideDownloadLocks(start);

export { startDownloadPipelineWorker, stopDownloadPipelineWorker, isDownloadPipelineWorkerRunning };
