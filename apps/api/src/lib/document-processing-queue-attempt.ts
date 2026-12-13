import { TaggedError } from "better-result";

import type { documentProcessingRuns } from "@/api/db/schema";
import {
  DOCUMENT_PROCESSING_MAX_ATTEMPTS,
  DOCUMENT_SOURCE_FAILURE_CODE,
} from "@/api/lib/document-processing-contract";
import { DocumentOcrError } from "@/api/lib/document-processing-ocr-result";
import {
  DocumentProcessingJobError,
  SEARCH_INDEX_FAILURE_CODE,
  SEARCHABLE_PDF_FAILURE_CODE,
} from "@/api/lib/document-processing-queue-policy";
import { runSourceVerdict } from "@/api/lib/document-understanding/run-source";
import { isTransientRedisConnectionError } from "@/api/lib/redis-error-classification";

const RETRYABLE_AUTOMATIC_OCR_FAILURE_CODES = [
  "not_configured",
  "processing_failed",
  "request_failed",
] as const;

/** An error and everything it wraps, outermost first. */
const causeChain = function* (error: unknown): Generator {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && !visited.has(current)) {
    yield current;
    visited.add(current);
    if (
      typeof current !== "object" ||
      current === null ||
      !("cause" in current)
    ) {
      return;
    }
    current = current.cause;
  }
};

const isLifecycleInterruptionError = ({
  error,
  lifecycleSignal,
}: {
  error: unknown;
  lifecycleSignal: AbortSignal;
}): boolean => {
  if (!lifecycleSignal.aborted) {
    return false;
  }

  for (const node of causeChain(error)) {
    if (node === lifecycleSignal.reason) {
      return true;
    }
  }
  return false;
};

export const settleDocumentProcessingAttemptError = async ({
  error,
  lifecycleSignal,
  markFailed,
  returnToQueue,
}: {
  error: unknown;
  lifecycleSignal: AbortSignal;
  markFailed: () => Promise<"settled" | "unsettled">;
  returnToQueue: () => Promise<void>;
}): Promise<"failed" | "interrupted" | "unsettled"> => {
  if (isLifecycleInterruptionError({ error, lifecycleSignal })) {
    await returnToQueue();
    return "interrupted";
  }
  const failureSettlement = await markFailed();
  return failureSettlement === "settled" ? "failed" : "unsettled";
};

/**
 * Wraps a failure the run-level path has already recorded.
 *
 * `markRunFailed` logs every attempt at the severity its outcome earns: WARN
 * while the durable retry model still has attempts left, ERROR with a capture
 * once at the terminal transition. The run then rethrows so BullMQ records the
 * job as failed, which hands the same error to the job-level handler. Without
 * a marker that handler cannot tell a settled attempt from machinery that
 * failed before any run was claimed, so it reports every attempt of a run that
 * is retrying by design.
 */
export class DocumentProcessingRunSettledError extends TaggedError(
  "DocumentProcessingRunSettledError",
)<{
  cause: unknown;
  message: string;
}> {}

export const DOCUMENT_PROCESSING_FAILURE_REPORT = {
  /** The run-level path already logged this attempt at its own severity. */
  ALREADY_REPORTED: "already-reported",
  /** Failed outside a claimed run, so this handler is its only reporter. */
  MACHINERY: "machinery",
  /** An expected Valkey transient that the job's own retry heals. */
  TRANSIENT_CONNECTION: "transient-connection",
} as const;

/**
 * A settled failure may wrap a connection error the run already reported, so
 * the settled marker has to be read before the transient classification.
 */
export const documentProcessingFailureReport = (error: unknown) => {
  if (error instanceof DocumentProcessingRunSettledError) {
    return DOCUMENT_PROCESSING_FAILURE_REPORT.ALREADY_REPORTED;
  }
  if (isTransientRedisConnectionError(error)) {
    return DOCUMENT_PROCESSING_FAILURE_REPORT.TRANSIENT_CONNECTION;
  }
  return DOCUMENT_PROCESSING_FAILURE_REPORT.MACHINERY;
};

export const isRetryableAutomaticOcrFailure = ({
  attemptCount,
  errorCode,
  requestSource,
}: {
  attemptCount: number;
  errorCode: string;
  requestSource: (typeof documentProcessingRuns.$inferSelect)["requestSource"];
}): boolean =>
  requestSource !== "manual" &&
  attemptCount < DOCUMENT_PROCESSING_MAX_ATTEMPTS &&
  (errorCode === RETRYABLE_AUTOMATIC_OCR_FAILURE_CODES[0] ||
    errorCode === RETRYABLE_AUTOMATIC_OCR_FAILURE_CODES[1] ||
    errorCode === RETRYABLE_AUTOMATIC_OCR_FAILURE_CODES[2]);

export const isRetryableSearchIndexFailure = (failureCode: string): boolean =>
  failureCode === SEARCH_INDEX_FAILURE_CODE;

export const isRetryableOcrDerivativeFailure = ({
  attemptCount,
  errorCode,
}: {
  attemptCount: number;
  errorCode: string;
}): boolean =>
  errorCode === SEARCHABLE_PDF_FAILURE_CODE &&
  attemptCount < DOCUMENT_PROCESSING_MAX_ATTEMPTS;

/**
 * The code a failed attempt persists. A verdict on the run's source names the
 * failure whichever stage wrapped it, so every kind of run settles it alike.
 */
export const documentProcessingFailureCode = (error: unknown): string => {
  for (const node of causeChain(error)) {
    const code = runSourceVerdict(node);
    if (code !== null) {
      return code;
    }
  }
  return DocumentProcessingJobError.is(error) || DocumentOcrError.is(error)
    ? error.code
    : "processing_failed";
};

const SOURCE_FAILURE_CODES: ReadonlySet<string> = new Set(
  Object.values(DOCUMENT_SOURCE_FAILURE_CODE),
);

/** Whether another attempt at the same source could end differently. */
export const isRetryableDocumentProcessingFailure = ({
  attemptCount,
  errorCode,
  kind,
  requestSource,
}: Pick<
  typeof documentProcessingRuns.$inferSelect,
  "attemptCount" | "kind" | "requestSource"
> & { errorCode: string }): boolean => {
  if (SOURCE_FAILURE_CODES.has(errorCode)) {
    return false;
  }
  return (
    kind !== "ocr" ||
    isRetryableAutomaticOcrFailure({
      attemptCount,
      errorCode,
      requestSource,
    }) ||
    isRetryableSearchIndexFailure(errorCode) ||
    isRetryableOcrDerivativeFailure({ attemptCount, errorCode })
  );
};
