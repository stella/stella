import { Result } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import type { SourceRawPartPresence } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { sanitizeErrorForOutput } from "@stll/errors";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { ExistingDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
  wrappedErrorDetail,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import type {
  ProcessResult,
  RawWriteFailureKind,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { storedArtifactPartPresence } from "@/api/handlers/case-law/ingestion/pipeline/raw-part-presence";
import {
  RawSourceRecordError,
  writeOwnedRawPayload,
} from "@/api/handlers/case-law/ingestion/pipeline/raw-payload";
import type { ProcessDecisionAttemptOptions } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { errorSystemFields } from "@/api/lib/errors/utils";
import {
  enqueueCaseLawRawSweepTx,
  rawSweepSettleAfter,
} from "@/api/lib/legal-search/case-law-raw-sweeps";
import {
  rawCopyTargetMismatchKey,
  type RawSourceWriteFailure,
  type RawSourceWriteWindow,
} from "@/api/lib/legal-search/raw-source-storage";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { pgErrorFields } from "@/api/lib/pg-error";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";

/** The raw writes one decision attempt makes under its decision. */
export type RawWriteState = {
  /**
   * Opened before the read that proves the decision is not erased, so every
   * raw write the attempt makes starts within the window of that read, and
   * an erasure's settled sweep comes after all of them.
   */
  window: RawSourceWriteWindow;
  /** Set once this attempt starts writing raw objects under its decision. */
  attempted: boolean;
};

type RecordAbandonedRawWriteOptions = {
  scopedDb: ScopedDb;
  existing: ExistingDecision | undefined;
  rawWrites: RawWriteState;
  decisionId: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
};

/**
 * Raw objects this attempt wrote for a decision whose row it will not
 * insert. Whether anything may keep them depends on whether a row or a
 * reservation for the id ever lands, which the sweeper decides once every
 * write for it is over; a failure to record that is left to the census.
 */
export const recordAbandonedRawWrite = async ({
  scopedDb,
  existing,
  rawWrites,
  decisionId,
  sourceId,
}: RecordAbandonedRawWriteOptions): Promise<void> => {
  if (existing !== undefined || !rawWrites.attempted) {
    return;
  }
  const recorded = await Result.tryPromise({
    try: async () =>
      await scopedDb(async (tx) => {
        await enqueueCaseLawRawSweepTx(tx, {
          decisionId,
          sourceId,
          firstAttemptAt: rawSweepSettleAfter(),
          settleAfter: rawSweepSettleAfter(),
        });
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(recorded)) {
    captureError(
      recorded.error,
      handlerErrorContext("pipeline.recordAbandonedRawWrite.recorded_error", {
        decisionId,
        sourceId,
        step: "processDecision.recordAbandonedRawWrite",
      }),
    );
  }
};

/**
 * A raw-source write for an existing decision did not land: its row keeps the
 * old input and the page holds until the write succeeds.
 */
const SOURCE_RAW_REWRITE_FAILED = failureSink({
  event: "case_law.ingestion.source_raw_rewrite_failed",
  expected: [],
});

/** The raw-source pointer the row write records. */
export type SourceRawArtifact = (
  | { s3UploadFailed: false }
  | { s3UploadFailed: true; failure: RawWriteFailureKind }
) & {
  sourceRawContentType: string | null;
  sourceRawS3Key: string | null;
  partPresence?: SourceRawPartPresence | null;
};

type AcquireSourceRawArtifactOptions = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  result: IngestionResult;
  existing: ExistingDecision | undefined;
  preservesExistingDetail: boolean;
  sourceId: SafeId<"caseLawSource">;
  decisionId: SafeId<"caseLawDecision">;
  rawWrites: RawWriteState;
};

/**
 * Acquire the raw-source artifact before persisting its hash. A new row
 * cannot safely advance without the artifact; an update preserves its old
 * key and carries a retryable failure through the eventual row outcome.
 */
export const acquireSourceRawArtifact = async ({
  result,
  existing,
  preservesExistingDetail,
  sourceId,
  decisionId,
  rawWrites,
  signal,
  s3Policy,
}: AcquireSourceRawArtifactOptions) => {
  const rawContentType = result.sourceRawContentType ?? "text/plain";
  const storedRawKey = existing?.sourceRawS3Key ?? null;
  const storedRawContentType = existing?.sourceRawContentType ?? null;

  const acquired = (artifact: SourceRawArtifact) =>
    ({ type: "acquired", artifact }) as const;

  if (preservesExistingDetail && existing !== undefined) {
    return acquired({
      s3UploadFailed: false,
      sourceRawS3Key: existing.sourceRawS3Key,
      sourceRawContentType: existing.sourceRawContentType,
    });
  }

  const rawWriteFailed = (error: unknown, failure: RawWriteFailureKind) => {
    if (!existing) {
      const safeError = sanitizeErrorForOutput(error);
      // New decision: hold the page's cursor and retry the slice.
      // Inserting with sourceRawS3Key: null would set sourceHash,
      // causing the dedup check to skip it permanently — the raw
      // source would be lost forever.
      //
      // Reported as retryable rather than thrown: the decision loop
      // catches a throw, counts it as skipped, and lets the cursor
      // advance, so a forward-only traversal passes the decision and
      // never returns to it. Only a retryable outcome reaches the
      // page-level hold.
      logger.error("case_law.ingestion.source_raw_write_failed", {
        sourceId,
        caseNumber: result.caseNumber,
        // Structured fields are validated codes, never caller text.
        ...errorSystemFields(error),
        ...pgErrorFields(error),
        "error.detail": wrappedErrorDetail(safeError),
      });
      captureError(
        safeError,
        handlerErrorContext("rawSource.insertFailure", {
          sourceId,
          step: "uploadSourceRaw",
        }),
      );

      return {
        type: "retry",
        outcome: {
          status: PROCESS_DECISION_STATUS.RETRYABLE,
          inserted: false,
          reason: PROCESS_DECISION_RETRY_REASON.SOURCE_RAW_WRITE,
          rawWriteFailure: failure,
        },
      } as const;
    }

    // The row is kept and the page holds, so the failure is observed here:
    // nothing downstream says why the decision keeps coming back.
    // The error itself, not its output projection: the failure owner reads
    // its tag and class to grade it, and keeps caller text out on its own.
    observeFailure(error, {
      sink: SOURCE_RAW_REWRITE_FAILED,
      ctx: {
        decisionId,
        source: sourceId,
        outcome: failure,
        step: "uploadSourceRaw",
      },
    });

    // Update: preserve existing S3 key and DO NOT advance sourceHash.
    // If we wrote the new hash with the old key, the hash mismatch
    // would never trigger again and the stale raw source could never
    // be corrected through normal ingestion.
    return acquired({
      s3UploadFailed: true,
      failure,
      sourceRawS3Key: existing.sourceRawS3Key,
      sourceRawContentType: existing.sourceRawContentType,
    });
  };

  /**
   * Store the payload and the files it names, answering its key, or
   * undefined when this observation carries none. Every write is
   * content-addressed and created only if absent, so a retry after a
   * failure between them lands nothing twice.
   */
  const writeRaw = async (): Promise<
    Result<string | undefined, RawSourceWriteFailure>
  > =>
    await writeOwnedRawPayload({
      ...(signal === undefined ? {} : { signal }),
      ...(s3Policy === undefined ? {} : { s3Policy }),
      result,
      sourceId,
      ownerId: decisionId,
      contentType: rawContentType,
      storedKey: storedRawKey,
      storedContentType: storedRawContentType,
      window: rawWrites.window,
      onWriteStart: () => {
        rawWrites.attempted = true;
      },
    });

  try {
    signal?.throwIfAborted();
    const written = await writeRaw();
    signal?.throwIfAborted();
    if (Result.isError(written)) {
      const targetMismatchKey = rawCopyTargetMismatchKey(written);
      if (targetMismatchKey !== null) {
        logger.warn("case_law.ingestion.source_raw_target_mismatch", {
          sourceId,
          decisionId,
          key: targetMismatchKey,
          storedKey: existing?.sourceRawS3Key ?? null,
        });
        if (existing !== undefined && existing.sourceRawS3Key !== null) {
          return { type: "target-mismatch" } as const;
        }
      }
      const refusal = RawSourceRecordError.fromWrite(
        written.error,
        existing === undefined ? decisionId : undefined,
      );
      if (refusal !== null) {
        return { type: "rejected", error: refusal } as const;
      }
      return rawWriteFailed(written.error, written.error._tag);
    }
    return written.value === undefined
      ? acquired({
          s3UploadFailed: false,
          sourceRawS3Key: null,
          sourceRawContentType: null,
          partPresence: null,
        })
      : acquired({
          s3UploadFailed: false,
          sourceRawS3Key: written.value,
          sourceRawContentType: rawContentType,
          partPresence: storedArtifactPartPresence(result, rawContentType),
        });
  } catch (error) {
    signal?.throwIfAborted();
    if (rawWrites.window.admission !== undefined) {
      throw error;
    }
    return rawWriteFailed(error, "thrown");
  }
};

type ArchivePreservedObservationRawOptions = AcquireSourceRawArtifactOptions &
  Pick<ProcessDecisionAttemptOptions, "inputProvenance" | "scopedDb">;

/** Archive fetched bodies before a partial observation advances only its watermark. */
export const archivePreservedObservationRaw = async ({
  inputProvenance,
  preservesExistingDetail,
  scopedDb,
  ...rawOptions
}: ArchivePreservedObservationRawOptions): Promise<
  ProcessResult | RawSourceRecordError | null
> => {
  if (
    inputProvenance.type !== "observation" ||
    !preservesExistingDetail ||
    rawOptions.existing === undefined
  ) {
    return null;
  }
  // The richer row retains its pointer and derived fields. The incoming
  // envelope and files remain archived under that decision's raw owner.
  const archived = await acquireSourceRawArtifact({
    ...rawOptions,
    preservesExistingDetail: false,
  });
  // The retry a failed write answers with, carrying why it did not land.
  let retry: ProcessResult | RawSourceRecordError;
  if (archived.type === "target-mismatch") {
    return null;
  }
  if (archived.type === "rejected") {
    retry = archived.error;
  } else if (archived.type === "retry") {
    retry = archived.outcome;
  } else if (archived.artifact.s3UploadFailed) {
    retry = {
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      inserted: false,
      reason: PROCESS_DECISION_RETRY_REASON.SOURCE_RAW_WRITE,
      rawWriteFailure: archived.artifact.failure,
    };
  } else {
    return null;
  }
  await recordAbandonedRawWrite({
    scopedDb,
    existing: rawOptions.existing,
    rawWrites: rawOptions.rawWrites,
    decisionId: rawOptions.decisionId,
    sourceId: rawOptions.sourceId,
  });
  return retry;
};

/**
 * The raw-source retry the row carries, independent of the corpus write.
 *
 * An update whose raw upload failed kept its old `sourceHash` so the next
 * pass re-observes the decision; reporting it complete would strand that
 * retry. Every return that would otherwise report a decision this pass
 * wrote as complete goes through here, so the single-decision path and the
 * page-batch path answer the same way. A row that was redacted or removed
 * while the batch ran has nothing left to re-observe, and is reported as
 * complete with `inserted: false`, so it is left alone.
 */
export const withSourceRawRetry = (
  rawArtifact: SourceRawArtifact,
  outcome: ProcessResult,
): ProcessResult =>
  rawArtifact.s3UploadFailed &&
  outcome.status === PROCESS_DECISION_STATUS.COMPLETE &&
  outcome.inserted
    ? {
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: true,
        reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
        rawWriteFailure: rawArtifact.failure,
      }
    : outcome;

type SweepLostRawWriteOptions = {
  rawWrites: RawWriteState;
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
};

/**
 * Record the upload in the transaction that saw retirement or erasure.
 * The sweeper rechecks ownership, preserving live archives and catching
 * uploads that landed after an erasure's own sweep.
 */
export const sweepLostRawWriteTx = async (
  tx: Transaction,
  { rawWrites, id, sourceId }: SweepLostRawWriteOptions,
): Promise<void> => {
  if (!rawWrites.attempted) {
    return;
  }
  await enqueueCaseLawRawSweepTx(tx, {
    decisionId: id,
    sourceId,
    firstAttemptAt: new Date(),
    settleAfter: rawSweepSettleAfter(),
  });
};
