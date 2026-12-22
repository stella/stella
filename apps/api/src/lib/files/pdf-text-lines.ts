import { Result } from "better-result";
import * as v from "valibot";

import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import {
  hasNativePdfWorker,
  readDarklinePages,
} from "@/api/lib/files/darkline";
import {
  PDF_WORKER_OPERATION,
  pdfGlyphPagesSchema,
  pdfLayoutPagesSchema,
  pdfMarkPagesSchema,
  pdfPagesSchema,
  pdfTextPagesSchema,
  pdfWorkerPath,
} from "@/api/lib/files/pdf-worker-protocol";
import { spawnBinaryWorker } from "@/api/lib/subprocess";

const PDF_TEXT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
// Long books carry four coordinates per printed line in addition to the text.
const PDF_LAYOUT_MAX_OUTPUT_BYTES = 24 * 1024 * 1024;

type PdfTextWorkerOptions = Pick<
  Parameters<typeof spawnBinaryWorker>[0],
  "maxRssBytes" | "signal"
>;

const invalidAnswer = (cause: unknown) =>
  new SubprocessError({
    message: "PDF text worker returned an invalid response",
    exitCode: 0,
    termination: null,
    cause,
  });

/** A reader of PDF text, run outside the caller's event loop. */
const textReader =
  <T>(
    operation: (typeof PDF_WORKER_OPERATION)[
      | "pages"
      | "textPages"
      | "layoutPages"
      | "markPages"
      | "glyphPages"
      | "verificationPages"],
    schema: v.GenericSchema<unknown, T>,
    args: readonly string[] = [],
  ) =>
  async (
    bytes: Uint8Array,
    timeoutMs: number,
    workerOptions: PdfTextWorkerOptions = {},
    pageNumbers: readonly number[] = [],
  ): Promise<Result<T, SubprocessError>> => {
    const result = await spawnBinaryWorker({
      workerPath: pdfWorkerPath(),
      args: [operation, ...args, ...pageNumbers.map(String)],
      stdin: new Blob([new Uint8Array(bytes)]),
      timeoutMs,
      maxOutputBytes:
        operation === PDF_WORKER_OPERATION.layoutPages ||
        operation === PDF_WORKER_OPERATION.verificationPages ||
        operation === PDF_WORKER_OPERATION.markPages
          ? PDF_LAYOUT_MAX_OUTPUT_BYTES
          : PDF_TEXT_MAX_OUTPUT_BYTES,
      ...workerOptions,
    });
    if (Result.isError(result)) {
      return Result.err(result.error);
    }
    const answer = Result.try({
      try: (): unknown => JSON.parse(new TextDecoder().decode(result.value)),
      catch: invalidAnswer,
    });
    if (Result.isError(answer)) {
      return Result.err(answer.error);
    }
    const parsed = v.safeParse(schema, answer.value);
    return parsed.success
      ? Result.ok(parsed.output)
      : Result.err(invalidAnswer(new v.ValiError(parsed.issues)));
  };

export const readWorkerMarkPages = textReader(
  PDF_WORKER_OPERATION.markPages,
  pdfMarkPagesSchema,
);

/** Each page as printed, its form entries and annotations included. */
export const readPdfPages = textReader(
  PDF_WORKER_OPERATION.pages,
  pdfPagesSchema,
);

// The text-only CLI does not supply coordinates. Use the same isolated
// Darkline document worker on every platform for layout-sensitive readers.
export const readIsolatedPdfLayoutPages = textReader(
  PDF_WORKER_OPERATION.layoutPages,
  pdfLayoutPagesSchema,
);

export const readVerificationPages = textReader(
  PDF_WORKER_OPERATION.verificationPages,
  pdfLayoutPagesSchema,
);

export const readIsolatedPdfGlyphPages = (pageNumbers: readonly number[]) =>
  textReader(PDF_WORKER_OPERATION.glyphPages, pdfGlyphPagesSchema, [
    JSON.stringify(pageNumbers),
  ]);

const readWorkerTextPages = textReader(
  PDF_WORKER_OPERATION.textPages,
  pdfTextPagesSchema,
);

/** The text of a PDF's opening pages, at most the given number. */
export const readPdfOpeningPages = (pageLimit: number) =>
  textReader(PDF_WORKER_OPERATION.textPages, pdfTextPagesSchema, [
    String(pageLimit),
  ]);

/** Every PDF page, including empty ones, parsed outside the caller's event loop. */
export const readIsolatedPdfTextPages = async (
  bytes: Uint8Array,
  timeoutMs: number,
  workerOptions: PdfTextWorkerOptions = {},
): Promise<Result<string[], SubprocessError>> => {
  if (hasNativePdfWorker()) {
    return await readDarklinePages({
      stdin: new Blob([new Uint8Array(bytes)]),
      timeoutMs,
      ...workerOptions,
    });
  }
  return await readWorkerTextPages(bytes, timeoutMs, workerOptions);
};

export const readPdfTextLines = async (
  bytes: Uint8Array,
  timeoutMs: number,
  workerOptions: PdfTextWorkerOptions = {},
): Promise<Result<string[], SubprocessError>> =>
  (await readIsolatedPdfTextPages(bytes, timeoutMs, workerOptions)).map(
    (pages) => pages.flatMap((page) => (page === "" ? [] : page.split("\n"))),
  );
