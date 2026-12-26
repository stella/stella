import { Result } from "better-result";

import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { convertToPdf } from "@/api/lib/files/gotenberg";
import {
  type RequestBudget,
  RequestOutOfTimeError,
  STORE_RESERVE_MS,
} from "@/api/lib/load/request-budget";

/** What a fill gives its caller: the document as DOCX (or its text), or a PDF. */
export type FillOutput = "docx" | "pdf";

/**
 * What a document of 340 pages takes at most, measured on half a processor
 * core: from the last text through clauses, rendering, letterhead and scan to
 * its DOCX, and from there to its PDF. Small documents take under a second.
 */
export const LARGE_DOCUMENT_MS = { build: 8100, convert: 17_900 } as const;

/** Ending the last model call, and recording what it wrote. */
const END_MODEL_WORK_MS = 2000;

const BUILD_DOCUMENT_MS = END_MODEL_WORK_MS + LARGE_DOCUMENT_MS.build;

/** What of a fill's request its model work leaves for the document. */
export const FILL_RESERVE_MS = {
  docx: BUILD_DOCUMENT_MS + STORE_RESERVE_MS,
  pdf: BUILD_DOCUMENT_MS + LARGE_DOCUMENT_MS.convert + STORE_RESERVE_MS,
} as const satisfies Record<FillOutput, number>;

/** What the model work of a fill in a request has: its signal and its time. */
export type FillModelTime = {
  operationSignal: AbortSignal;
  requestMs: number;
};

/**
 * The time of a fill that answers one web request: its model work, on the
 * member's computer and in the cloud together, has the request's time but for
 * what the document needs after it. What is not written when it ends is named
 * in the result; a client that has gone ends it at once.
 */
export const webFillTime = (
  budget: RequestBudget,
  output: FillOutput,
): FillModelTime => {
  const reserveMs = FILL_RESERVE_MS[output];
  const left = budget.remaining(reserveMs);
  if (Result.isError(left)) {
    return { operationSignal: AbortSignal.abort(left.error), requestMs: 0 };
  }
  const requestMs = left.value - reserveMs;
  return {
    operationSignal: AbortSignal.any([
      budget.signal,
      AbortSignal.timeout(requestMs),
    ]),
    requestMs,
  };
};

/**
 * A filled document as PDF, within what its request has left beside storing
 * it. A conversion that this time ended says so.
 */
export const convertFilledDocument = async (
  budget: RequestBudget,
  document: ScannedFile,
) => {
  const left = budget.remaining(STORE_RESERVE_MS);
  if (Result.isError(left)) {
    return Result.err(left.error);
  }
  const converted = await convertToPdf(document, {
    limitMs: left.value - STORE_RESERVE_MS,
  });
  if (Result.isOk(converted)) {
    return Result.ok(converted.value);
  }
  // One that used up its time ends with just the reserve left.
  return Result.err(
    Result.isError(budget.remaining(STORE_RESERVE_MS + 1))
      ? new RequestOutOfTimeError()
      : converted.error,
  );
};
