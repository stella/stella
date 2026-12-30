import * as v from "valibot";

import type { HiddenTextReason } from "@/api/lib/files/pdf-visible-text";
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

/**
 * Characters of page text a worker answers with, all pages together. Over the
 * longest text any reader takes: a reader cuts or refuses the text itself, and
 * could not tell a text cut here from a whole one.
 */
export const PDF_PAGE_TEXTS_MAX_CHARS = 2_500_000;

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
  /**
   * What stdin's pages show: a `visiblePdfReportSchema` line. With `copy` as
   * the next argument the PDF a model may read follows it, or nothing when
   * that is stdin itself.
   */
  visible: "visible",
} as const;

/** What the `visible` operation adds to its report. */
export const VISIBLE_PDF_WANTED = {
  /** The text of the pages, also when none hides any. */
  pages: "pages",
  /** The PDF without what it hides. */
  copy: "copy",
} as const;
export type VisiblePdfWanted =
  (typeof VISIBLE_PDF_WANTED)[keyof typeof VISIBLE_PDF_WANTED];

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

const HIDDEN_TEXT_REASONS = {
  notDrawn: "notDrawn",
  noContrast: "noContrast",
  clipped: "clipped",
  covered: "covered",
  layerOff: "layerOff",
  outsidePage: "outsidePage",
  tooSmall: "tooSmall",
} as const satisfies { [Reason in HiddenTextReason]: Reason };

export const VISIBLE_PDF_REFUSAL = {
  encrypted: "encrypted",
  tooComplex: "too_complex",
  unreadable: "unreadable",
} as const;

/** A run of text its page does not show, in displayed page points. */
export const hiddenTextSchema = v.strictObject({
  pageNumber,
  text: v.string(),
  reason: v.picklist(Object.values(HIDDEN_TEXT_REASONS)),
  box: v.strictObject({
    left: v.number(),
    top: v.number(),
    width: v.number(),
    height: v.number(),
  }),
});

export const visiblePdfReportSchema = v.variant("status", [
  v.strictObject({
    status: v.literal("read"),
    pageCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
    hidden: v.array(hiddenTextSchema),
    /** How many there are; `hidden` lists the first of them. */
    hiddenTotal: v.pipe(v.number(), v.integer(), v.minValue(0)),
    /**
     * Null when no page hides text, and any reader of the file will do; the
     * caller may ask for the pages all the same.
     */
    shown: v.nullable(
      v.strictObject({
        /** Each page's text in page order, without what it hides. */
        pages: v.array(v.string()),
        /**
         * The pages that hide text, and in a `copy` those that could not be
         * compared with their text; the others read as in any reader.
         */
        hidingPages: v.array(pageNumber),
        /** Pages that draw something but show no text: only recognition reads them. */
        unreadPages: v.array(pageNumber),
      }),
    ),
  }),
  v.strictObject({
    status: v.literal("refused"),
    reason: v.picklist(Object.values(VISIBLE_PDF_REFUSAL)),
  }),
]);

export type VisiblePdfReport = v.InferOutput<typeof visiblePdfReportSchema>;
