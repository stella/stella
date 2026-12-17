import { Result } from "better-result";
import * as v from "valibot";

import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import {
  PDF_WORKER_OPERATION,
  pdfPagesSchema,
  pdfTextLinesSchema,
  pdfWorkerPath,
} from "@/api/lib/files/pdf-worker-protocol";
import { spawnBinaryWorker } from "@/api/lib/subprocess";

const PDF_TEXT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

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
    operation: (typeof PDF_WORKER_OPERATION)["pages" | "textLines"],
    schema: v.GenericSchema<unknown, T>,
  ) =>
  async (
    bytes: Uint8Array,
    timeoutMs: number,
    workerOptions: PdfTextWorkerOptions = {},
  ): Promise<Result<T, SubprocessError>> => {
    const result = await spawnBinaryWorker({
      workerPath: pdfWorkerPath(),
      args: [operation],
      stdin: new Blob([new Uint8Array(bytes)]),
      timeoutMs,
      maxOutputBytes: PDF_TEXT_MAX_OUTPUT_BYTES,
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

/** Every PDF text line. */
export const readPdfTextLines = textReader(
  PDF_WORKER_OPERATION.textLines,
  pdfTextLinesSchema,
);

/** Each page as printed, its form entries and annotations included. */
export const readPdfPages = textReader(
  PDF_WORKER_OPERATION.pages,
  pdfPagesSchema,
);
