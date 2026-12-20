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
  /** Includes printed form entries and annotations. */
  pages: "pages",
  /**
   * Renders stdin, of the type in the next argument, as a PDF on stdout,
   * within the `PdfRenderBudget` (JSON) in the argument after it.
   */
  render: "render",
  textPages: "text-pages",
  layoutPages: "layout-pages",
  verificationPages: "verification-pages",
  markPages: "mark-pages",
  /** Independent font decoding for selected pages only. */
  glyphPages: "glyph-pages",
  /** Renders stdin's first page as a PNG on stdout (`renderPdfFirstPagePng`). */
  thumbnail: "thumbnail",
} as const;

export const pdfWorkerOperationSchema = v.picklist(
  Object.values(PDF_WORKER_OPERATION),
);

export const pdfTextPagesSchema = v.array(v.string());

export const pdfMarkPagesSchema = v.array(
  v.pipe(
    v.strictObject({
      pageNumber: v.pipe(v.number(), v.integer(), v.minValue(1)),
      text: v.string(),
      boxes: v.array(v.pipe(v.number(), v.finite())),
    }),
    v.check(({ text, boxes }) => boxes.length === text.length * 4),
  ),
);

export const PDF_GLYPH_PAGE_LIMIT = 64;
const pageNumber = v.pipe(v.number(), v.integer(), v.minValue(1));
export const pdfGlyphSelectionSchema = v.pipe(
  v.array(pageNumber),
  v.minLength(1),
  v.maxLength(PDF_GLYPH_PAGE_LIMIT),
);
export const pdfGlyphPagesSchema = v.pipe(
  v.array(
    v.strictObject({
      pageNumber,
      text: v.string(),
      periods: v.pipe(v.number(), v.integer(), v.minValue(0)),
    }),
  ),
  v.maxLength(PDF_GLYPH_PAGE_LIMIT),
);

export const pdfLayoutPagesSchema = v.array(
  v.strictObject({
    pointHeight: v.number(),
    text: v.string(),
    lineBoxes: v.array(
      v.strictObject({
        x: v.number(),
        y: v.number(),
        width: v.number(),
        height: v.number(),
      }),
    ),
  }),
);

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
