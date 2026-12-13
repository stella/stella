/**
 * What a run learned about its own source. A run ends at once on a source
 * another attempt cannot read, and only an operation on that source can
 * establish this: the same refusal while a run writes its derivative says
 * nothing about the file the run was started for.
 */
import { Result } from "better-result";

import {
  DOCUMENT_SOURCE_FAILURE_CODE,
  type DocumentSourceFailureCode,
} from "@/api/lib/document-processing-contract";
import {
  EXTRACTION_WORKER_ERROR_CODE,
  ExtractionWorkerError,
} from "@/api/lib/errors/tagged-errors";
import {
  S3ObjectMissingError,
  S3ObjectRefusedError,
} from "@/api/lib/s3-presign";

const verdictOn = (error: unknown): DocumentSourceFailureCode | null => {
  if (S3ObjectMissingError.is(error)) {
    return DOCUMENT_SOURCE_FAILURE_CODE.fileMissing;
  }
  if (S3ObjectRefusedError.is(error)) {
    return error.established === "refused"
      ? DOCUMENT_SOURCE_FAILURE_CODE.accessDenied
      : DOCUMENT_SOURCE_FAILURE_CODE.accessDeniedOrFileMissing;
  }
  return ExtractionWorkerError.is(error) &&
    error.code === EXTRACTION_WORKER_ERROR_CODE.parser
    ? DOCUMENT_SOURCE_FAILURE_CODE.parserFailed
    : null;
};

/** Written by {@link withRunSource} alone, so no other stage can claim one. */
const sourceVerdicts = new WeakMap<object, DocumentSourceFailureCode>();

/**
 * Read or parse the run's source object, and nothing else. The failure
 * leaves as it was raised; one that ends the run is remembered as such.
 */
export const withRunSource = async <T>(
  operation: () => Promise<T>,
): Promise<T> => {
  const attempted = operation();
  const outcome = await Result.tryPromise({
    try: async () => await attempted,
    catch: (cause) => cause,
  });
  if (Result.isError(outcome)) {
    const { error } = outcome;
    const verdict = verdictOn(error);
    if (verdict !== null && typeof error === "object" && error !== null) {
      sourceVerdicts.set(error, verdict);
    }
  }
  return await attempted;
};

/** The verdict a source operation left on this very error, if any. */
export const runSourceVerdict = (
  error: unknown,
): DocumentSourceFailureCode | null =>
  typeof error === "object" && error !== null
    ? (sourceVerdicts.get(error) ?? null)
    : null;
