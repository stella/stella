import { panic, Result } from "better-result";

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

/**
 * The same for a document of a few pages, rounded up from under 0.7 s and, for
 * the first PDF of an idle converter, 1.1 s.
 */
const SMALL_DOCUMENT_MS = { build: 1000, convert: 2000 } as const;

/**
 * The {@link fillWeight} from which a document has the time of a large one:
 * about 170 pages, half the document measured. In between, the time grows
 * with the weight, well above what 69 and 171 pages took.
 */
export const LARGE_DOCUMENT_WEIGHT = 1_000_000;

/** Ending the last model call, and recording what it wrote. */
const END_MODEL_WORK_MS = 2000;

/** What of a fill's request its model work leaves for a document of `weight`. */
export const fillReserveMs = (output: FillOutput, weight: number): number => {
  const share = Math.min(1, weight / LARGE_DOCUMENT_WEIGHT);
  const step = (name: keyof typeof LARGE_DOCUMENT_MS) =>
    Math.ceil(
      SMALL_DOCUMENT_MS[name] +
        share * (LARGE_DOCUMENT_MS[name] - SMALL_DOCUMENT_MS[name]),
    );
  const docx = END_MODEL_WORK_MS + step("build") + STORE_RESERVE_MS;
  switch (output) {
    case "docx":
      return docx;
    case "pdf":
      return docx + step("convert");
    default:
      output satisfies never;
      return panic("Unknown output of a fill");
  }
};

/** What the model work of a fill has of its request. */
export type FillModelTime = {
  /** Ends all of the fill's model work, wherever it runs. */
  operationSignal?: AbortSignal | undefined;
  /** What the member's computer has; a cloud model behind it shares it. */
  requestMs: number;
};

/** Read when the model work starts, for a document of the given weight. */
export type FillModelTimeOf = (weight: number) => FillModelTime;

/**
 * The time of a fill whose answer one web request waits for: its model work,
 * on the member's computer and in the cloud together, has the request's time
 * but for what the document needs after it. What is not written when it ends
 * is named in the result; a client that has gone ends it at once.
 */
export const webFillTime =
  (budget: RequestBudget, output: FillOutput): FillModelTimeOf =>
  (weight) => {
    const reserveMs = fillReserveMs(output, weight);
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
 * The time of a fill that ends with its document however long a cloud model
 * takes: a document saved into a matter, or one no web request waits for. Only
 * the member's computer keeps to a request's time.
 */
export const computerFillTime =
  (budget: RequestBudget): FillModelTimeOf =>
  (weight) => ({
    requestMs: Math.max(
      0,
      budget.remaining().unwrapOr(0) - fillReserveMs("docx", weight),
    ),
  });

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
