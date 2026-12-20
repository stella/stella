/**
 * A matter document's PDF with the reader's marks written in as standard
 * text markup annotations, for the copy a download hands over.
 *
 * What is written depends on the export mode, decided here and nowhere else:
 * `highlights` writes highlights by style, colour and position only, with no
 * comment text, no author names and no comment-only marks;
 * `highlightsWithComments` adds comments, their words and author names.
 *
 * Each mark is placed with `placeMark`, the rule the web viewer draws it by,
 * on the current Darkline page text, so the copy carries exactly the marks
 * the viewer shows on this file and at the same glyphs. The annotations are
 * appended as one incremental update: the stored bytes are a byte-for-byte
 * prefix of the copy, so a signature keeps covering its revision.
 *
 * Anything that cannot take the annotations without harm keeps the stored
 * bytes unchanged: a certification whose permission forbids annotations
 * (ISO 32000-1 12.8.2.2, P = 1 or 2), an encrypted file, a file that cannot be
 * read or can only be rewritten. The download never fails over its marks.
 */

import { panic, Result, TaggedError } from "better-result";

import type {
  ReaderAnnotationColor,
  ReaderAnnotationKind,
  ReaderAnnotationStyle,
} from "@stll/api-contract/legal-reader-annotations";
import type { MarkedPdfExportMode } from "@stll/api-contract/marked-pdf-export";
import {
  PDF_COMMENT_MARK,
  placeMark,
  unpackPageGlyphs,
} from "@stll/api-contract/pdf-mark-placement";
import type {
  MarkAnchor,
  MarkPageText,
} from "@stll/api-contract/pdf-mark-placement";
import { DARKLINE_OFFSET_VERSION } from "@stll/api-contract/pdf-page-lines";

import { openPdfEditor } from "@/api/lib/files/darkline-page-editor";
import {
  pdfPageTextSha256,
  readIsolatedMarkPages,
} from "@/api/lib/files/pdf-page-text";
import {
  appendAnnotationRevision,
  PdfRevisionAppendError,
} from "@/api/lib/files/pdf-signatures";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

class MarkedPdfWriteError extends TaggedError("MarkedPdfWriteError")<{
  message: string;
  cause: unknown;
}> {}

const MARKED_PDF_FAILURE = failureSink({
  event: "files.marked_pdf.failed",
  expected: [],
});

/** One row of a mark, as the caller may see it. */
export type PdfMark = MarkAnchor & {
  kind: ReaderAnnotationKind;
  color: ReaderAnnotationColor | null;
  style: ReaderAnnotationStyle | null;
  /** The note; a comment's words, on the first row of its group. */
  body: string | null;
  /** Shown beside the mark in the viewer, so already the reader's to see. */
  authorName: string;
};

/** Why the copy is the stored bytes as they are. */
export const MARKED_PDF_UNCHANGED = {
  noMarks: "no-marks",
  certified: "certified-without-annotations",
  cannotAppend: "cannot-append",
  unreadable: "unreadable",
} as const;
export type MarkedPdfUnchangedReason =
  (typeof MARKED_PDF_UNCHANGED)[keyof typeof MARKED_PDF_UNCHANGED];

export type MarkedPdf =
  | { status: "marked"; bytes: Uint8Array; annotationCount: number }
  | { status: "unchanged"; reason: MarkedPdfUnchangedReason };

/**
 * The highlighter colour each swatch is written as. A swatch's on-screen
 * colour is a theme token that changes with the theme; a PDF annotation needs
 * one sRGB colour that reads on white paper under a multiply blend.
 */
const MARK_SRGB = {
  yellow: [1, 0.85, 0.2],
  green: [0.49, 0.85, 0.4],
  sky: [0.4, 0.75, 0.95],
  violet: [0.74, 0.6, 0.95],
  red: [0.95, 0.42, 0.42],
} as const satisfies Record<
  ReaderAnnotationColor,
  readonly [red: number, green: number, blue: number]
>;

type MarkupSubtype = "Highlight" | "Underline" | "Squiggly" | "StrikeOut";

const STYLE_SUBTYPE = {
  highlight: "Highlight",
  underline: "Underline",
  squiggly: "Squiggly",
  strikethrough: "StrikeOut",
} as const satisfies Record<ReaderAnnotationStyle, MarkupSubtype>;

/** What one mark is written as: its subtype, colour and words. */
type MarkAnnotation = {
  subtype: MarkupSubtype;
  color: ReaderAnnotationColor;
  contents: string;
  title: string;
};

/** A mark as the viewer draws it: its subtype and colour. */
const markLook = (mark: PdfMark): Pick<MarkAnnotation, "color" | "subtype"> =>
  mark.kind === "highlight" && mark.color !== null && mark.style !== null
    ? { subtype: STYLE_SUBTYPE[mark.style], color: mark.color }
    : {
        subtype: STYLE_SUBTYPE[PDF_COMMENT_MARK.style],
        color: PDF_COMMENT_MARK.color,
      };

/**
 * What a mark is written as in each export mode, or null when the mode
 * leaves it out. The plain copy carries which passages were highlighted and
 * nothing else: a comment, and any author or note, stays inside the firm.
 */
const MARK_ANNOTATION_BY_MODE = {
  highlights: (mark) =>
    mark.kind === "highlight"
      ? { ...markLook(mark), contents: "", title: "" }
      : null,
  highlightsWithComments: (mark) => ({
    ...markLook(mark),
    contents: mark.body ?? "",
    title: mark.authorName.trim(),
  }),
} as const satisfies Record<
  MarkedPdfExportMode,
  (mark: PdfMark) => MarkAnnotation | null
>;

type WriteMarksOptions = {
  /** The marks the caller may see on this document, in any order. */
  marks: readonly PdfMark[];
  /** What of the marks the copy carries. */
  mode: MarkedPdfExportMode;
  /** The stored PDF bytes; never modified. */
  source: Uint8Array;
  /** The file being downloaded, which `placeMark` places marks for. */
  viewedFieldId: string;
};

const readExportPages = async (
  source: Uint8Array,
  current: ReadonlySet<number>,
  signed: boolean,
) => {
  const revision = signed
    ? await (
        await import("@/api/lib/files/pdf-signing/signed-marks")
      ).openSignedMarks(source)
    : null;
  if (revision === "cannotAppend" || revision === "certified") {
    return Result.err(MARKED_PDF_UNCHANGED[revision]);
  }
  const currentPages = new Map<number, MarkPageText>();
  if (current.size > 0) {
    const extracted = await readIsolatedMarkPages(source, current);
    if (extracted.isErr()) {
      return Result.err(MARKED_PDF_UNCHANGED.unreadable);
    }
    for (const glyphs of extracted.value) {
      currentPages.set(glyphs.pageNumber, {
        ...unpackPageGlyphs(glyphs),
        sha256: pdfPageTextSha256(glyphs.text),
        lineOrder: null,
        pdfOffsetVersion: DARKLINE_OFFSET_VERSION,
      });
    }
  }
  return Result.ok({ revision, currentPages });
};

/**
 * The stored PDF with every placeable mark appended as a text markup
 * annotation, or why it stays as stored.
 */
export const writeMarksIntoPdf = async ({
  marks,
  mode,
  source,
  viewedFieldId,
}: WriteMarksOptions): Promise<MarkedPdf> => {
  const marked = await Result.tryPromise({
    try: async (): Promise<Result<MarkedPdf, PdfRevisionAppendError>> => {
      const annotationFor = MARK_ANNOTATION_BY_MODE[mode];
      const written = marks.flatMap((mark) => {
        const annotation = annotationFor(mark);
        return annotation === null ? [] : [{ mark, annotation }];
      });
      if (written.length === 0) {
        return Result.ok({
          status: "unchanged",
          reason: MARKED_PDF_UNCHANGED.noMarks,
        });
      }
      const current = new Set(written.map(({ mark }) => mark.pageNumber));
      // Keep signed revisions on the same incremental path as signing.
      const writable = await openPdfEditor(source);
      if (writable.isErr() && writable.error !== "signed") {
        return Result.ok({
          status: "unchanged",
          reason: MARKED_PDF_UNCHANGED.cannotAppend,
        });
      }
      using editor = writable.isOk() ? writable.value : null;
      // Darkline checks encryption and signatures when opening the editor.
      // Only a signed revision needs a second parser.
      const pages = await readExportPages(source, current, editor === null);
      if (pages.isErr()) {
        return Result.ok({ status: "unchanged", reason: pages.error });
      }
      const { revision, currentPages } = pages.value;
      let annotationCount = 0;
      for (const { mark, annotation } of written) {
        const read = currentPages.get(mark.pageNumber);
        const placement = placeMark({
          anchor: mark,
          page: read,
          pagesRead: true,
          viewedFieldId,
        });
        if (read === undefined || placement.type !== "placed") {
          continue;
        }
        const { color, contents, subtype, title } = annotation;
        if (editor) {
          editor.mark(
            mark.pageNumber - 1,
            subtype,
            new Float64Array(
              placement.boxes.flatMap(({ x, y, width, height }) => [
                x,
                y,
                width,
                height,
              ]),
            ),
            new Float64Array(MARK_SRGB[color]),
            contents || undefined,
            title || undefined,
          );
        } else if (
          !revision?.mark(mark.pageNumber, subtype, MARK_SRGB[color], {
            rects: placement.boxes,
            ...(contents.length > 0 && { contents }),
            ...(title.length > 0 && { title }),
          })
        ) {
          continue;
        }
        annotationCount += 1;
      }
      if (annotationCount === 0) {
        return Result.ok({
          status: "unchanged",
          reason: MARKED_PDF_UNCHANGED.noMarks,
        });
      }

      if (editor) {
        const bytes = editor.append();
        if (
          bytes.length <= source.length ||
          !Buffer.from(bytes.buffer, bytes.byteOffset, source.length).equals(
            source,
          )
        ) {
          return Result.ok({
            status: "unchanged",
            reason: MARKED_PDF_UNCHANGED.cannotAppend,
          });
        }
        return Result.ok({ status: "marked", bytes, annotationCount });
      }
      if (!revision) {
        return panic("Missing signed revision");
      }
      const appended = await appendAnnotationRevision(revision.pdf);
      return appended.map((bytes) => ({
        status: "marked",
        bytes,
        annotationCount,
      }));
    },
    catch: (cause) =>
      new MarkedPdfWriteError({
        message: "Could not prepare marked PDF",
        cause,
      }),
  });
  const result = marked.andThen((value) => value);
  if (result.isOk()) {
    return result.value;
  }
  observeFailure(result.error, {
    sink: MARKED_PDF_FAILURE,
    ctx: { mode },
  });
  return {
    status: "unchanged",
    reason: PdfRevisionAppendError.is(result.error)
      ? MARKED_PDF_UNCHANGED.cannotAppend
      : MARKED_PDF_UNCHANGED.unreadable,
  };
};
