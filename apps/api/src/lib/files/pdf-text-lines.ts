import { Result } from "better-result";
import * as v from "valibot";

import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import {
  hasNativePdfWorker,
  readDarklinePages,
} from "@/api/lib/files/darkline";
import {
  PDF_WORKER_OPERATION,
  pdfTextPagesSchema,
  pdfWorkerPath,
} from "@/api/lib/files/pdf-worker-protocol";
import { spawnBinaryWorker } from "@/api/lib/subprocess";

const PDF_TEXT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

type PdfTextWorkerOptions = Pick<
  Parameters<typeof spawnBinaryWorker>[0],
  "maxRssBytes" | "signal"
>;

/** Every PDF page, including empty ones, parsed outside the caller's event loop. */
export const readPdfTextPages = async (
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
  const result = await spawnBinaryWorker({
    workerPath: pdfWorkerPath(),
    args: [PDF_WORKER_OPERATION.textPages],
    stdin: new Blob([new Uint8Array(bytes)]),
    timeoutMs,
    maxOutputBytes: PDF_TEXT_MAX_OUTPUT_BYTES,
    ...workerOptions,
  });
  if (Result.isError(result)) {
    return result;
  }
  return Result.try({
    try: () =>
      v.parse(
        pdfTextPagesSchema,
        JSON.parse(new TextDecoder().decode(result.value)),
      ),
    catch: (cause) =>
      new SubprocessError({
        message: "PDF text worker returned an invalid response",
        exitCode: 0,
        termination: null,
        cause,
      }),
  });
};

export const readPdfTextLines = async (
  bytes: Uint8Array,
  timeoutMs: number,
  workerOptions: PdfTextWorkerOptions = {},
): Promise<Result<string[], SubprocessError>> =>
  (await readPdfTextPages(bytes, timeoutMs, workerOptions)).map((pages) =>
    pages.flatMap((page) => (page === "" ? [] : page.split("\n"))),
  );
