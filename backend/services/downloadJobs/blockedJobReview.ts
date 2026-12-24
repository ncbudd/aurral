import path from "path";
import fs from "fs/promises";
import {
  countJobAttempts,
  downloadTracker,
  isTrackAttemptCapped,
  NEEDS_ATTENTION_REASON,
  type DownloadJob,
} from "./downloadTracker.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { getActiveDownloadAttemptId, withPipelineCommitLock } from "./downloadCancellation.ts";
import { buildTrackDestination, resolveDownloadRoot } from "../downloadPaths.ts";
import {
  commitDownloadedFile,
  joinUnderRoot,
  buildTrackFileName,
  sanitizePathPart,
  writeImportedFileMetadata,
} from "../downloadUtils.ts";
import { recordPipelineJobSuccess, refreshCompletedPipelinePlaylist } from "../pipelineHelpers.ts";
import { attemptTrackRequest } from "../releaseManifest.ts";
import { loadReleaseManifest } from "../releaseResolver.ts";
import { classifyQualityJob } from "../qualityProfileService.ts";
import { withDownloadStepLock } from "./downloadLocks.ts";
import { discardReviewFile } from "./reviewFiles.ts";
import { logger } from "../logger.ts";
import { asAppError } from "../../../lib/errors.ts";
import { recordTrackJobFailed } from "../aurralHistoryService.ts";
import { registerLocalApprovalFollowUps } from "./downloadOwnerClient.ts";
import {
  getReviewMode,
  validateDownloadedTrackFile,
  type AutoReview,
  type ReviewMode,
} from "../trackMatching/postDownloadValidator.ts";
import { lookupExpectedDurationMs } from "./trackSearchContext.ts";

const approvalFollowUps = new Set<Promise<void>>();

export const hasApprovalFollowUps = () => approvalFollowUps.size > 0;
registerLocalApprovalFollowUps(hasApprovalFollowUps);

const getBlockedJob = (jobId: string) => {
  const job = downloadTracker.getJob(jobId);
  return job?.status === "blocked" ? job : null;
};

const logFollowUpFailure = (job: DownloadJob, playlistId: string, error: unknown) => {
  const failure = asAppError(error);
  logger.warn("downloads", "Approved track was imported but playlist follow-up failed", {
    jobId: job.id,
    playlistId,
    reason: failure?.message || String(error),
  });
};

const publishApprovedImport = (job: DownloadJob, playlistId: string) => {
  const followUp = withDownloadStepLock(playlistId, () => refreshCompletedPipelinePlaylist(job))
    .catch((error) => logFollowUpFailure(job, playlistId, error))
    .finally(() => approvalFollowUps.delete(followUp));
  approvalFollowUps.add(followUp);
};

const reviewFileExists = async (job: DownloadJob) =>
  Boolean(job.stagingPath && (await fs.stat(job.stagingPath).catch(() => null))?.isFile());

export async function approveBlockedJob(jobId: string) {
  const job = getBlockedJob(jobId);
  if (!job) return { status: 404, error: "Blocked job not found" };
  const downloadAttemptId = getActiveDownloadAttemptId(job.id);
  if (!(await reviewFileExists(job))) {
    await denyBlockedJob(job.id, { reason: "Review file is gone", fileGone: true });
    return { status: 404, error: "The file to review is gone, so Aurral is searching again" };
  }
  const sourcePath = String(job.stagingPath).trim();
  const ext = path.extname(sourcePath).toLowerCase();
  const albumDir = sanitizePathPart(job.albumName, "Unknown Album");
  const artistDir = sanitizePathPart(job.artistName, "Unknown Artist");
  const playlistId = job.playlistId || job.playlistType;
  const destination = buildTrackDestination(playlistId, artistDir, albumDir, {
    ephemeral: Boolean(flowPlaylistConfig.getFlow(playlistId)),
    album: job,
  });
  const finalDir = joinUnderRoot(resolveDownloadRoot(), destination);
  const finalName = buildTrackFileName(job, ext || ".mp3");
  const release = await loadReleaseManifest(job.albumMbid, job.releaseMbid).catch(() => null);
  const resolvedTrack = attemptTrackRequest(job, release);

  const committed = await withPipelineCommitLock(
    {
      jobId: job.id,
      playlistId,
      playlistGeneration: job.playlistGeneration,
      downloadAttemptId,
    },
    async () => {
      if (!getBlockedJob(job.id)) return null;
      const committedPath = await commitDownloadedFile(sourcePath, path.join(finalDir, finalName));
      await writeImportedFileMetadata(committedPath, resolvedTrack, {
        source: job.downloadSource || "downloads",
        jobId: job.id,
      });
      const recorded = await recordPipelineJobSuccess({
        downloadTracker,
        job,
        committedFinalPath: committedPath,
      });
      return { committedPath, recorded };
    },
  );
  if (committed.cancelled) return { status: 409, error: "Download job was removed" };
  if (!committed.result) return { status: 404, error: "Blocked job not found" };
  const { committedPath, recorded } = committed.result;
  await discardReviewFile(job);
  try {
    await classifyQualityJob(downloadTracker.getJob(job.id));
  } catch (error) {
    logFollowUpFailure(job, playlistId, error);
  }
  if (recorded) publishApprovedImport(job, playlistId);
  return { status: 200, path: committedPath };
}

export async function denyBlockedJob(
  jobId: string,
  {
    reason = "Denied by user",
    fileGone = false,
    timedOut = false,
  }: { reason?: string; fileGone?: boolean; timedOut?: boolean } = {},
) {
  const job = getBlockedJob(jobId);
  if (!job) return { status: 404, error: "Blocked job not found" };
  // Approval imports under this lock. Re-check inside it, so a denial cannot
  // delete the file of an approval in progress or reopen an approved song.
  const committed = await withPipelineCommitLock(
    {
      jobId: job.id,
      playlistId: job.playlistId || job.playlistType,
      playlistGeneration: job.playlistGeneration,
      downloadAttemptId: getActiveDownloadAttemptId(job.id),
    },
    async () => {
      if (!getBlockedJob(job.id)) return false;
      if (!fileGone) {
        await discardReviewFile(job);
        const deniedSourceKey =
          job.downloadSource === "slskd"
            ? `${String(job.remoteUsername || "").trim()}\0${String(job.remoteFilename || "").trim()}`
            : String(job.releaseGuid || "").trim();
        if (job.downloadSource && deniedSourceKey) {
          downloadTracker.recordDeniedSource(job.id, job.downloadSource, deniedSourceKey, {
            explicit: !timedOut,
          });
        }
      }
      // LOCAL PATCH (redownload loop): a denial tries the next candidate at
      // most DENIED_CANDIDATE_LIMIT times per job, and never past the song's
      // attempt limit; then the song waits for someone to search for it.
      const stop =
        countJobAttempts(job.id, "blocked") >= DENIED_CANDIDATE_LIMIT || isTrackAttemptCapped(job);
      if (stop) {
        downloadTracker.setFailed(job.id, `${reason}. ${NEEDS_ATTENTION_REASON}`);
        return "stopped";
      }
      downloadTracker.setPending(job.id, reason, { asRetryCycle: false });
      return "retrying";
    },
  );
  if (committed.cancelled) return { status: 409, error: "Download job was removed" };
  if (!committed.result) return { status: 404, error: "Blocked job not found" };
  if (committed.result === "stopped") {
    recordTrackJobFailed(job, `${reason} — needs attention`);
    return { status: 200, stopped: true };
  }
  recordTrackJobFailed(job, `${reason} — will retry`);
  return { status: 200 };
}

export const DENIED_CANDIDATE_LIMIT = 3;

// LOCAL PATCH (automatic review) -----------------------------------------
// A held download is decided by the automatic-review rules instead of a
// person: it is imported when the rules accept it (or it is the job's best
// candidate), else denied, which tries the next candidate under the caps and
// finally fails the song as "needs attention" (it then shows under Missing).
// An upgrade of a file the Library has is imported only when it verifies.
export async function autoResolveBlockedJob(
  jobId: string,
  { reviewMode = getReviewMode() }: { reviewMode?: ReviewMode } = {},
): Promise<AutoReview | null> {
  if (reviewMode !== "auto") return null;
  const job = getBlockedJob(jobId);
  if (!job) return null;
  const log = (review: AutoReview) =>
    logger.info("downloads", `Automatic review ${review.outcome}: ${review.rule}`, {
      jobId: job.id,
      artist: job.artistName,
      track: job.trackName,
    });
  if (!(await reviewFileExists(job))) {
    const review: AutoReview = { outcome: "deny", rule: "review file is gone" };
    log(review);
    await denyBlockedJob(job.id, { reason: "Review file is gone", fileGone: true });
    return review;
  }
  if (!job.durationMs) {
    const durationMs = await lookupExpectedDurationMs(job).catch(() => null);
    if (durationMs) downloadTracker.updateMetadata(job.id, { durationMs });
  }
  const current = getBlockedJob(jobId);
  if (!current?.stagingPath) return null;
  const validation = await validateDownloadedTrackFile({
    request: {
      ...attemptTrackRequest(current, null),
      upgradeForJobId: current.upgradeForJobId || null,
      manualReplacementSearch: current.manualReplacementSearch === true,
    },
    filePath: current.stagingPath,
    source: current.downloadSource || undefined,
    options: { reviewMode: "auto" },
  }).catch(() => null);
  const accept =
    validation?.valid === true ||
    (!current.upgradeForJobId && validation?.autoReview?.outcome === "best-candidate");
  const review: AutoReview = accept
    ? {
        outcome: "approve",
        rule:
          validation?.autoReview?.rule || (validation?.valid ? "file verified" : "best candidate"),
      }
    : {
        outcome: "deny",
        rule:
          validation?.autoReview?.rule ||
          String(validation?.reason || "evidence too weak to accept").replace(
            /^denied automatically: /,
            "",
          ),
      };
  log(review);
  if (accept) {
    const approved = await approveBlockedJob(current.id);
    if (approved.status === 200) {
      downloadTracker.updateMetadata(current.id, {
        reason: `accepted automatically: ${review.rule}`,
      });
      return review;
    }
    if (!getBlockedJob(current.id)) return review;
  }
  await denyBlockedJob(current.id, { reason: `Denied automatically: ${review.rule}` });
  return { ...review, outcome: "deny" };
}

// Every held download at once, as after an update or on the review timer.
export async function autoResolveBlockedJobs(options: { reviewMode?: ReviewMode } = {}) {
  let resolved = 0;
  for (const job of downloadTracker.getByStatus("blocked")) {
    try {
      if (await autoResolveBlockedJob(job.id, options)) resolved += 1;
    } catch (error) {
      // One file that cannot be moved must not keep every song after it waiting.
      logger.warn("downloads", "Automatic review failed for one song", {
        jobId: job.id,
        error: asAppError(error)?.message,
      });
    }
  }
  return resolved;
}
// -------------------------------------------------------------------------

const REVIEW_WAIT_MS = 3 * 24 * 60 * 60 * 1000;

// A song held for review longer than three days, or whose file is gone, is
// searched again instead of waiting for a decision indefinitely.
export async function retryStaleReviews(now = Date.now()) {
  // LOCAL PATCH (automatic review): with reviewMode "auto" nothing waits for
  // a person; this timer (every 15 minutes, so also soon after startup)
  // decides every held download, including ones held before the update.
  if (getReviewMode() === "auto") return autoResolveBlockedJobs({ reviewMode: "auto" });
  const cutoff = now - REVIEW_WAIT_MS;
  let retried = 0;
  for (const job of downloadTracker.getByStatus("blocked")) {
    const expired = job.completedAt != null && job.completedAt <= cutoff;
    let options: { reason: string; fileGone?: boolean; timedOut?: boolean } | null = null;
    if (!(await reviewFileExists(job))) {
      options = { reason: "Review file is gone", fileGone: true };
    } else if (expired) {
      options = { reason: "Review timed out", timedOut: true };
    }
    if (!options) continue;
    const outcome = await denyBlockedJob(job.id, options);
    if (outcome.status === 200) retried += 1;
  }
  return retried;
}
