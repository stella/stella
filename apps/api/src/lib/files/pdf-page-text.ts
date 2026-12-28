import { unpackPageGlyphs } from "@stll/api-contract/pdf-mark-placement";
import { sha256Hex } from "@stll/sha256/bun";

import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import { readFontEncodingCopy } from "@/api/lib/files/darkline-page-editor";
import { readBookLines } from "@/api/lib/files/pdf-break-marks";
import {
  readVerificationPages,
  readWorkerMarkPages,
} from "@/api/lib/files/pdf-text-lines";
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

export const readPdfPageTexts = async ({
  bytes,
}: {
  bytes: Uint8Array;
}): Promise<PdfPageText[]> =>
  (await readVerificationPages(bytes, LIMITS.extractionTimeoutMs))
    .unwrap("The PDF worker could not read page text.")
    .map(({ text, lineBoxes }, index) => ({
      pageNumber: index + 1,
      text,
      lineBoxes,
    }));

const readPdfRecoveryPages = async (
  bytes: Uint8Array,
  pageNumbers: ReadonlySet<number>,
) => {
  const pdf = (await openDarklineDocument(bytes)).unwrap(
    "Darkline must open the PDF for text recovery.",
  );
  try {
    return Array.from(pageNumbers, (pageNumber) => ({
      pageNumber,
      text: readBookLines(pdf, pageNumber - 1)
        .unwrap("Darkline must read lines from the recovery page.")
        .map((line) => line.text)
        .join("\n"),
    }));
  } finally {
    pdf.close();
  }
};

/** The digest a mark keeps of the page text it was placed on. */
export const pdfPageTextSha256 = (text: string): string => sha256Hex(text);

// Compare native Unicode mapping and explicit simple-font encoding. For
// reordered columns, attest dots only when the entire page agrees.
export const readPdfGlyphPages = async (
  bytes: Uint8Array,
  pageNumbers: ReadonlySet<number>,
) => {
  const original = await readPdfRecoveryPages(bytes, pageNumbers);
  const damaged = original
    .filter((page) => page.text.includes("\uFFFD"))
    .map((page) => page.pageNumber);
  const copy = damaged.length
    ? await readFontEncodingCopy(bytes, damaged)
    : undefined;
  const alternate = new Map(
    copy
      ? (await readPdfRecoveryPages(copy, new Set(damaged))).map(
          (page) => [page.pageNumber, page.text] as const,
        )
      : [],
  );
  return original.map(({ pageNumber, text }) => {
    const encoded = alternate.get(pageNumber);
    // Only attest periods when every unknown glyph is accounted for
    // and all other characters match, in order, within this decoder.
    let periods = 0;
    if (encoded) {
      const repaired = text.replaceAll("\uFFFD", () => {
        periods += 1;
        return ".";
      });
      if (encoded !== repaired) {
        periods = 0;
      }
    }
    return { pageNumber, text: periods ? text : (encoded ?? text), periods };
  });
};
