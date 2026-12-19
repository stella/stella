import * as v from "valibot";

import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";

export const PDF_WORKER_PARSE_ERROR_EXIT_CODE = 65;
/** A rendered PDF larger than `LIMITS.fileDerivativePdfMaxBytes`. */
export const PDF_WORKER_TOO_LARGE_EXIT_CODE = 66;
/** An image within the full render budget but past this render's. */
export const PDF_WORKER_OVER_BUDGET_EXIT_CODE = 67;

export const pdfWorkerPath = () =>
  resolveRuntimeWorkerPath({
    outputFile: RUNTIME_WORKER_FILES.pdf,
    sourceDir: import.meta.dir,
    sourceFile: "pdf-worker.ts",
  });

export const PDF_WORKER_OPERATION = {
  encryption: "encryption",
  /** Reads each page as printed: form entries and annotations included. */
  pages: "pages",
  /**
   * Renders stdin, of the type in the next argument, as a PDF on stdout,
   * within the `PdfRenderBudget` (JSON) in the argument after it.
   */
  render: "render",
  textLines: "text-lines",
  /** Renders stdin's first page as a PNG on stdout (`renderPdfFirstPagePng`). */
  thumbnail: "thumbnail",
} as const;

export const pdfWorkerOperationSchema = v.picklist(
  Object.values(PDF_WORKER_OPERATION),
);

export const pdfTextLinesSchema = v.array(v.string());

/**
 * Each page in order: its text lines, the pixels of the images it names, and
 * whether something filled in on it is missing from the lines.
 */
export const pdfPagesSchema = v.array(
  v.strictObject({
    lines: v.array(v.string()),
    imagePixels: v.number(),
    lacksFilledInText: v.boolean(),
  }),
);

export type PdfPage = v.InferOutput<typeof pdfPagesSchema>[number];
