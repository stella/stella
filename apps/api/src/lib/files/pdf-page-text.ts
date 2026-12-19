/**
 * A PDF's text page by page, as LibPDF extracts it in reading order
 * (`readPdfPageLines`): each page's `text`, its lines joined by "\n".
 * Legacy verification claims and document marks are UTF-16
 * offsets into exactly this string, and the web viewer reads the same bytes
 * with the same extractor (`extractPDFPageSearchTexts`), so an offset stored
 * here indexes the same unit there.
 */

import { unpackPageGlyphs } from "@stll/api-contract/pdf-mark-placement";
import {
  pdfPageLinesText,
  readPdfPageLines,
} from "@stll/api-contract/pdf-page-lines";
import { sha256Hex } from "@stll/sha256/bun";

import { readWorkerMarkPages } from "@/api/lib/files/pdf-text-lines";
import { LIMITS } from "@/api/lib/limits";

/** Only requested pages, with one rectangle per UTF-16 unit. */
export const readIsolatedMarkPages = async (
  bytes: Uint8Array,
  pageNumbers: ReadonlySet<number>,
) =>
  await readWorkerMarkPages(bytes, LIMITS.extractionTimeoutMs, {}, [
    ...pageNumbers,
  ]);

/** Where one extracted line sits on its page, in PDF points. */
export type PdfLineBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type PdfPageText = {
  /** 1-based, as the viewer numbers pages. */
  pageNumber: number;
  /** Kept as extracted, never trimmed: offsets index into it. */
  text: string;
  /**
   * One box per line of `text` (its "\n"-separated lines, in order), so a
   * reader of paragraphs can weigh indents and gaps. Null for a text not
   * read from a PDF's lines, which has no geometry to pair with them.
   */
  lineBoxes: readonly PdfLineBox[] | null;
};

/** The box around a line's glyphs, its spaces included, as LibPDF boxes a
 *  line. */
const lineBoxOf = (line: readonly PdfLineBox[]): PdfLineBox => {
  let left = Number.POSITIVE_INFINITY;
  let bottom = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let top = Number.NEGATIVE_INFINITY;
  for (const bbox of line) {
    left = Math.min(left, bbox.x);
    bottom = Math.min(bottom, bbox.y);
    right = Math.max(right, bbox.x + bbox.width);
    top = Math.max(top, bbox.y + bbox.height);
  }
  return line.length === 0
    ? { x: 0, y: 0, width: 0, height: 0 }
    : { x: left, y: bottom, width: right - left, height: top - bottom };
};

/** Keep the exact searchPage text the viewer indexes. The book layout
 * reader can split a line at a column gutter, changing stored offsets. */
export const verificationPage = (
  glyphs: Parameters<typeof unpackPageGlyphs>[0],
) => {
  const { text, boxesByOffset } = unpackPageGlyphs(glyphs);
  let start = 0;
  const lineBoxes = text.split("\n").map((line) => {
    const end = start + line.length;
    const boxes = boxesByOffset.slice(start, end).filter((box) => box !== null);
    start = end + 1;
    return lineBoxOf(boxes);
  });
  return { text, lineBoxes };
};

type ReadPdfPageTextsOptions = {
  bytes: Uint8Array;
  /** The 1-based pages to read; every page when absent. A number past the
   *  last page is skipped. */
  pageNumbers?: ReadonlySet<number>;
};

export const readPdfPageTexts = async ({
  bytes,
  pageNumbers,
}: ReadPdfPageTextsOptions): Promise<PdfPageText[]> => {
  const { PDF } = await import("@libpdf/core");
  const pdf = await PDF.load(bytes);
  const pages: PdfPageText[] = [];
  for (const [pageIndex, page] of pdf.getPages().entries()) {
    const pageNumber = pageIndex + 1;
    if (pageNumbers !== undefined && !pageNumbers.has(pageNumber)) {
      continue;
    }
    const { lines } = readPdfPageLines(page.extractText());
    pages.push({
      pageNumber,
      text: pdfPageLinesText(lines),
      lineBoxes: lines.map((line) => lineBoxOf(line.map(({ bbox }) => bbox))),
    });
  }
  return pages;
};

/** The digest a mark keeps of the page text it was placed on. */
export const pdfPageTextSha256 = (text: string): string => sha256Hex(text);
