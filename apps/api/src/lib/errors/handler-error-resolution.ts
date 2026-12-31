import { Panic, Result, UnhandledException } from "better-result";

import { LIMITER_STORE_UNAVAILABLE } from "@stll/api-contract/action-admission";
import { SERVICE_BUSY_CODE } from "@stll/api-contract/error";

import { DocxArchiveError } from "@/api/lib/docx-archive";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/errors/action-admission-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  DOCUMENT_PARSER_LIMIT_CODE,
  isDocumentParserLimitError,
} from "@/api/lib/file-scan/docx-parser-errors";
import { WorkRefusal } from "@/api/lib/load/work-admission";
import { LimiterStoreUnavailableError } from "@/api/lib/rate-limit/store-unavailable";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

/** How far a typed status is followed through transport wrappers. */
export const MAX_TRANSPORT_WRAPPER_DEPTH = 3;

/**
 * The wrappers a typed status is followed through: a throw inside
 * `Result.tryPromise` arrives as `UnhandledException`, one inside a
 * `Result.gen` body as `Panic`, both carrying the original as `cause`.
 */
export const TRANSPORT_WRAPPERS = [UnhandledException, Panic] as const;

const isTransportWrapper = (
  value: unknown,
): value is Panic | UnhandledException =>
  TRANSPORT_WRAPPERS.some((wrapper) => wrapper.is(value));

const archiveHandlerError = (error: unknown): HandlerError<422> | null => {
  let candidate = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_WRAPPER_DEPTH; depth++) {
    if (DocxArchiveError.is(candidate)) {
      return new HandlerError({
        status: 422,
        message: "Invalid archive",
        cause: candidate,
      });
    }
    if (HandlerError.is(candidate)) {
      if (candidate.status !== 500) {
        break;
      }
      candidate = candidate.cause;
      continue;
    }
    if (!isTransportWrapper(candidate)) {
      return null;
    }
    candidate = candidate.cause;
  }
  return null;
};

const admissionHandlerError = (
  error: unknown,
  contactUrl?: string,
): HandlerError | null => {
  let candidate = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_WRAPPER_DEPTH; depth++) {
    if (LimiterStoreUnavailableError.is(candidate)) {
      return new HandlerError({
        ...LIMITER_STORE_UNAVAILABLE,
        cause: candidate,
      });
    }
    if (ActionAdmissionError.is(candidate)) {
      return new HandlerError({
        ...actionAdmissionRefusal(candidate, contactUrl),
        cause: candidate,
      });
    }
    if (HandlerError.is(candidate) && candidate.status !== 500) {
      break;
    }
    if (!(candidate instanceof Error)) {
      return null;
    }
    const wrapper = candidate;
    const cause = Result.try(() => wrapper.cause);
    if (Result.isError(cause)) {
      return null;
    }
    candidate = cause.value;
  }
  return null;
};

const legalHoldHandlerError = (error: unknown): HandlerError | null => {
  let candidate = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_WRAPPER_DEPTH; depth++) {
    if (LegalHoldActiveError.is(candidate)) {
      return legalHoldRefusal(candidate);
    }
    if (HandlerError.is(candidate) && candidate.status !== 500) {
      break;
    }
    if (!(candidate instanceof Error)) {
      break;
    }
    const wrapper = candidate;
    const cause = Result.try(() => wrapper.cause);
    if (Result.isError(cause)) {
      break;
    }
    candidate = cause.value;
  }
  return null;
};

/**
 * Resolves a bounded DOCX parser limit error (`422`) or a worker-pool load
 * refusal (`503`) directly or through transport / 500 domain wrappers, so
 * callers that wrap unknown errors do not turn an expected refusal into a 500
 * or a misleading 400/422.
 */
export const docxParserRefusalHandlerError = (
  error: unknown,
): HandlerError<422 | 503> | null => {
  let candidate = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_WRAPPER_DEPTH; depth++) {
    if (isDocumentParserLimitError(candidate)) {
      return new HandlerError({
        status: 422,
        code: DOCUMENT_PARSER_LIMIT_CODE,
        message: candidate.message,
        retryable: false,
        cause: candidate,
      });
    }
    if (
      WorkRefusal.is(candidate) &&
      candidate.reason === "busy" &&
      candidate.pool === "docx-light"
    ) {
      return new HandlerError({
        status: 503,
        code: SERVICE_BUSY_CODE,
        message:
          "Documents are taking longer than usual. Try again in a moment.",
        retryable: true,
        retryAfterMs: candidate.retryAfterMs,
        cause: candidate,
      });
    }
    if (HandlerError.is(candidate) && candidate.status !== 500) {
      break;
    }
    if (!(candidate instanceof Error)) {
      return null;
    }
    const wrapper = candidate;
    const cause = Result.try(() => wrapper.cause);
    if (Result.isError(cause)) {
      return null;
    }
    candidate = cause.value;
  }
  return null;
};

/**
 * The typed `HandlerError` an error carries, or null.
 *
 * A handler that throws a status rarely throws it here directly; it arrives
 * inside one of the transport wrappers above. Grading the wrapper spends the
 * status the thrower chose, so a refusal the caller could act on (an upstream
 * 503, a misconfiguration) is reported as a generic 500.
 *
 * Env-free, so the failure grader reads a status exactly as the request
 * pipeline answers it.
 */
export const resolveHandlerError = (
  error: unknown,
  contactUrl?: string,
): HandlerError | null => {
  const legalHold = legalHoldHandlerError(error);
  if (legalHold !== null) {
    return legalHold;
  }
  const admission = admissionHandlerError(error, contactUrl);
  if (admission !== null) {
    return admission;
  }
  const archive = archiveHandlerError(error);
  if (archive !== null) {
    return archive;
  }
  const docxRefusal = docxParserRefusalHandlerError(error);
  if (docxRefusal !== null) {
    return docxRefusal;
  }
  let candidate = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_WRAPPER_DEPTH; depth++) {
    if (HandlerError.is(candidate)) {
      return candidate;
    }
    if (!isTransportWrapper(candidate)) {
      return null;
    }
    candidate = candidate.cause;
  }

  return null;
};
