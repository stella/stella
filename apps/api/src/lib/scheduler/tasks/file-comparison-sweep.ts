import { Result } from "better-result";

import { sanitizeErrorAttributesForOutput } from "@stll/errors";

import type { SafeDb } from "@/api/db/safe-db-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { errorTag } from "@/api/lib/errors/error-tag";
import { walkDueRows } from "@/api/lib/scheduler/due-row-walk";
import {
  schedulerFailureCause,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import {
  deleteExpiredFileComparisonUploads,
  FILE_COMPARISON_SWEEP_LIMIT,
  fileComparisonExpiryCursor,
  readExpiredFileComparisonUploads,
} from "@/api/lib/uploads/file-comparison/sweep";
import type { DeleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";

export const SWEEP_FILE_COMPARISON_UPLOADS_TASK =
  "fileComparisons.sweepExpired" as const;

const FILE_COMPARISON_SWEEP_MAX_BATCHES = 8;
const FILE_COMPARISON_SWEEP_MAX_DURATION_MS = 60_000;

type SweepDependencies = {
  maxBatches?: number;
  maxDurationMs?: number;
  now?: () => number;
  rootSafeDb?: SafeDb;
  deleteObject?: DeleteStagedObject;
  pageSize?: number;
};

export const createSweepFileComparisonUploadsTask =
  ({
    maxBatches = FILE_COMPARISON_SWEEP_MAX_BATCHES,
    maxDurationMs = FILE_COMPARISON_SWEEP_MAX_DURATION_MS,
    now = () => performance.now(),
    rootSafeDb,
    deleteObject,
    pageSize = FILE_COMPARISON_SWEEP_LIMIT,
  }: SweepDependencies = {}): SchedulerTask =>
  /**
   * Comparison staging is the one storage class no later call is obliged to
   * clean up: an agent that reserves two uploads and never compares them, or a
   * client whose PUT never lands, leaves rows and possibly objects behind. The
   * sweep is what makes the expiry in the row real. An upload it cannot delete
   * is tried once per lap and keeps no other waiting.
   */
  async (context) => {
    const { db, logger, runId, signal } = context;
    signal.throwIfAborted();
    const safeDb =
      rootSafeDb ??
      (async (run) =>
        await Result.tryPromise(
          async () => await withAggregateTransaction(db, run),
        ));
    const deadline = now() + maxDurationMs;
    const summary = { scanned: 0, sweptUploads: 0, failed: 0 };
    const failures: Error[] = [];
    const cutoff = context.dueAt.claimedAtDate();
    const walked = await Result.tryPromise({
      try: async () =>
        await walkDueRows({
          context,
          decodeCursor: fileComparisonExpiryCursor.decode,
          readPage: async (after) => {
            const page = await readExpiredFileComparisonUploads({
              after,
              cutoff,
              limit: pageSize,
              safeDb,
            });
            return Result.isError(page)
              ? await Promise.reject(page.error)
              : page.value;
          },
          maxPages: maxBatches,
          isOverdue: () => now() >= deadline,
          work: async (uploads) => {
            const deleted = await deleteExpiredFileComparisonUploads({
              cutoff,
              deleteObject,
              safeDb,
              signal,
              uploads,
            });
            const page = Result.isError(deleted)
              ? deleted.error.summary
              : deleted.value;
            summary.scanned += page.scanned;
            summary.sweptUploads += page.sweptUploads;
            summary.failed += page.failed;
            if (Result.isError(deleted)) {
              failures.push(deleted.error);
            }
          },
        }),
      catch: (cause) => cause,
    });
    if (Result.isError(walked)) {
      failures.push(schedulerFailureCause(walked.error));
    }
    const failure = failures.at(0);
    const outcome = failure ? Result.err(failure) : Result.ok(summary);

    const { sweptUploads } = summary;
    const audit = await Result.tryPromise({
      try: async () =>
        await recordSystemAudit(db, "system:file-comparison-sweep", {
          subject: runId,
          counts: { sweptUploads },
        }),
      catch: (cause) => cause,
    });
    logger.info(
      "scheduler.file_comparison_uploads_swept",
      sanitizeErrorAttributesForOutput({
        "fileComparisonUploads.swept": sweptUploads,
        "fileComparisonUploads.scanned": summary.scanned,
        "fileComparisonUploads.failed": summary.failed,
        "fileComparisonUploads.end": walked.unwrapOr("failed"),
      }),
    );
    if (Result.isError(outcome)) {
      if (Result.isError(audit)) {
        logger.warn(
          "file_comparison.sweep_audit_failed",
          sanitizeErrorAttributesForOutput({
            "error.type": errorTag(audit.error),
          }),
        );
      }
      return Result.err(
        new SchedulerTaskFailure({
          cause: outcome.error,
          message: outcome.error.message,
        }),
      );
    }
    if (Result.isError(audit)) {
      return Result.err(
        new SchedulerTaskFailure({
          cause: schedulerFailureCause(audit.error),
          message: "Comparison expiry audit failed",
        }),
      );
    }
    return Result.ok(undefined);
  };

export const sweepFileComparisonUploads =
  createSweepFileComparisonUploadsTask();
