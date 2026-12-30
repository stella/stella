import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import { labelPdfForModel } from "@/api/lib/files/darkline-page-editor";
import { readPdfTextLines } from "@/api/lib/files/pdf-text-lines";
import {
  PDF_WORKER_OPERATION,
  pdfWorkerPath,
  VISIBLE_PDF_WANTED,
  type VisiblePdfReport,
  visiblePdfReportSchema,
} from "@/api/lib/files/pdf-worker-protocol";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { spawnBinaryWorker } from "@/api/lib/subprocess";

/** Room for the longest report the worker writes, every character escaped. */
const REPORT_MAX_BYTES = 20 * 1024 * 1024;
const LINE_END = 0x0a;

export type VisiblePdfOptions = Pick<
  Parameters<typeof spawnBinaryWorker>[0],
  "maxRssBytes" | "signal"
> & { timeoutMs?: number };

type RunVisibleOptions = VisiblePdfOptions & {
  args: string[];
  maxOutputBytes: number;
};

const invalidAnswer = (cause: unknown) =>
  new SubprocessError({
    message: "The PDF worker returned an invalid visible-text answer",
    exitCode: 0,
    termination: null,
    cause,
  });

const MODEL_PDF_CHECK_SINK = failureSink({
  event: "files.model_pdf_check_failed",
  expected: [],
});

const SHOWN_TEXT_CHECK_SINK = failureSink({
  event: "files.shown_text_check_failed",
  expected: [],
});

const runVisible = async (
  source: Uint8Array,
  {
    args,
    timeoutMs = LIMITS.visiblePdfTimeoutMs,
    ...options
  }: RunVisibleOptions,
): Promise<
  Result<{ report: VisiblePdfReport; rest: Uint8Array }, SubprocessError>
> => {
  const answer = await spawnBinaryWorker({
    ...options,
    workerPath: pdfWorkerPath(),
    args: [PDF_WORKER_OPERATION.visible, ...args],
    stdin: new Blob([new Uint8Array(source)]),
    timeoutMs,
  });
  if (answer.isErr()) {
    return Result.err(answer.error);
  }
  const end = answer.value.indexOf(LINE_END);
  const json = Result.try({
    try: (): unknown =>
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          answer.value.subarray(0, end),
        ),
      ),
    catch: invalidAnswer,
  });
  if (json.isErr()) {
    return Result.err(json.error);
  }
  const report = v.safeParse(visiblePdfReportSchema, json.value);
  return report.success
    ? Result.ok({ report: report.output, rest: answer.value.subarray(end + 1) })
    : Result.err(invalidAnswer(new v.ValiError(report.issues)));
};

/** What a PDF's pages show, read outside the caller's event loop. */
export const readVisiblePdf = async (
  source: Uint8Array,
  {
    everyPage = false,
    ...options
  }: VisiblePdfOptions & {
    /** Give the text of the pages also when none hides any. */
    everyPage?: boolean;
  } = {},
): Promise<Result<VisiblePdfReport, SubprocessError>> =>
  (
    await runVisible(source, {
      ...options,
      args: everyPage ? [VISIBLE_PDF_WANTED.pages] : [],
      maxOutputBytes: REPORT_MAX_BYTES,
    })
  ).map(({ report }) => report);

/** A page hides text and no copy without it could be made. */
export class HiddenTextNotRemovedError extends TaggedError(
  "HiddenTextNotRemovedError",
)<{
  message: string;
}> {}

/** The check did not finish or could not read the file, so no model gets it. */
export class PdfNotCheckedError extends TaggedError("PdfNotCheckedError")<{
  message: string;
  cause?: unknown;
}> {}

/** The caller withdrew before the PDF was ready. */
export class ModelPdfCancelledError extends TaggedError(
  "ModelPdfCancelledError",
)<{
  message: string;
}> {}

const cancelled = () =>
  Result.err(
    new ModelPdfCancelledError({ message: "The PDF is no longer needed" }),
  );

/** `unfinished`: the check itself failed, which says nothing about the file. */
export type ModelPdfCheck = VisiblePdfReport | { status: "unfinished" };

/**
 * A PDF as a model may read it. Only `read` makes one, so no route can hand a
 * model a PDF that was not checked for text its pages do not show. A page the
 * check cannot settle goes as a picture; a file it cannot read does not go.
 *
 * Transient: never store or deliver it in place of the document.
 */
export class ModelPdf {
  readonly bytes: Uint8Array;

  private constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  static async read(
    source: Uint8Array,
    options: VisiblePdfOptions = {},
  ): Promise<
    Result<
      ModelPdf,
      HiddenTextNotRemovedError | PdfNotCheckedError | ModelPdfCancelledError
    >
  > {
    const { signal } = options;
    if (signal?.aborted) {
      return cancelled();
    }
    const read = await runVisible(source, {
      ...options,
      args: [VISIBLE_PDF_WANTED.copy],
      maxOutputBytes: REPORT_MAX_BYTES + LIMITS.fileDerivativePdfMaxBytes,
    });
    if (read.isErr()) {
      if (signal?.aborted) {
        return cancelled();
      }
      observeFailure(read.error, { sink: MODEL_PDF_CHECK_SINK });
      return Result.err(
        new PdfNotCheckedError({
          message: "The check of the PDF did not finish",
          cause: read.error,
        }),
      );
    }
    const { report, rest } = read.value;
    if (report.status === "refused") {
      return Result.err(
        new PdfNotCheckedError({
          message: `The PDF could not be checked: ${report.reason}`,
        }),
      );
    }
    if (report.shown === null) {
      return Result.ok(new ModelPdf(source));
    }
    if (rest.byteLength > 0) {
      return Result.ok(new ModelPdf(rest));
    }
    return Result.err(
      report.hiddenTotal > 0
        ? new HiddenTextNotRemovedError({
            message: "The PDF contains hidden text that could not be left out",
          })
        : new PdfNotCheckedError({
            message: "A page of the PDF could not be checked or drawn",
          }),
    );
  }

  /** The same PDF with each page stamped, so a model can cite the page. */
  async labelled(label: (pageIndex: number) => string) {
    const { content, pageCount } = await labelPdfForModel(this.bytes, label);
    return { content: new ModelPdf(content), pageCount };
  }

  toBase64() {
    return this.bytes.toBase64();
  }
}

/** The check may take this share of a reader's time; reading needs the rest. */
const CHECK_TIME_SHARE = 0.5;

/** A PDF's own text page by page. */
export type PdfPageTexts = {
  /** In page order; empty for a page that shows no text. */
  texts: string[];
  /** 1-based pages that draw something but have no text. */
  unreadPages: number[];
};

/** What `readShownPdfText` found out, and the time left of the caller's. */
type ShownPdfText = {
  /** Null when the file may be read as it is: nothing hidden, or unchecked. */
  shown: {
    pages: string[];
    hidingPages: number[];
    unreadPages: number[];
  } | null;
  /** Every page's own text, when asked for; null for an unchecked file. */
  pages: PdfPageTexts | null;
  check: ModelPdfCheck;
  remainingMs: number;
};

/**
 * For readers of a PDF's text: the text its pages show when some of it is
 * hidden. A file the check cannot read or finish in time is read as it is; the
 * only error is the caller's own cancellation.
 */
export const readShownPdfText = async (
  source: Uint8Array,
  timeoutMs: number,
  options: Omit<VisiblePdfOptions, "timeoutMs"> & {
    everyPage?: boolean;
  } = {},
): Promise<Result<ShownPdfText, SubprocessError>> => {
  const started = performance.now();
  const report = await readVisiblePdf(source, {
    ...options,
    timeoutMs: Math.max(1, Math.floor(timeoutMs * CHECK_TIME_SHARE)),
  });
  if (report.isErr()) {
    if (options.signal?.aborted) {
      return Result.err(report.error);
    }
    // A long file runs out of time as a matter of course.
    if (report.error.termination?.reason === "timeout") {
      logger.warn("files.shown_text_check_timed_out", {
        sizeBytes: source.byteLength,
      });
    } else {
      observeFailure(report.error, { sink: SHOWN_TEXT_CHECK_SINK });
    }
  }
  const read =
    report.isOk() && report.value.status === "read" ? report.value : null;
  const listed = read?.shown ?? null;
  const shown = listed && listed.hidingPages.length > 0 ? listed : null;
  return Result.ok({
    shown,
    pages:
      options.everyPage && listed
        ? { texts: listed.pages, unreadPages: listed.unreadPages }
        : null,
    // The check says what a file hides, whoever asked for its pages.
    check: read
      ? { ...read, shown }
      : report.unwrapOr({ status: "unfinished" }),
    remainingMs: Math.max(
      1,
      Math.floor(timeoutMs - (performance.now() - started)),
    ),
  });
};

/** `readPdfTextLines` without the text the pages do not show. */
export const readShownPdfTextLines = async (
  source: Uint8Array,
  timeoutMs: number,
  options: Omit<VisiblePdfOptions, "timeoutMs"> = {},
): Promise<Result<string[], SubprocessError>> => {
  const checked = await readShownPdfText(source, timeoutMs, options);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const { shown, remainingMs } = checked.value;
  return shown === null
    ? await readPdfTextLines(source, remainingMs, options)
    : Result.ok(
        shown.pages.flatMap((page) => (page === "" ? [] : page.split("\n"))),
      );
};
