/**
 * Pages in the shape LibPDF's `PDFPage.extractText()` returns, built from
 * text placed on a page, for tests of what reads that shape.
 */

import type { ExtractedPdfChar, ExtractedPdfPageText } from "./pdf-page-lines";

// Glyphs as LibPDF extracts them from a simple font: a letter advances half
// an em, a space a little over a quarter. Boxes rise from 0.2 em below the
// baseline to 0.8 em above it.
export const SIZE = 10;
export const LETTER_EM = 0.5;
const SPACE_EM = 0.28;
/** LibPDF joins runs whose baselines are this close into one line. */
const LIBPDF_BASELINE_TOLERANCE = 2;
/** LibPDF inserts a space where glyphs on a line stand this far apart. */
const LIBPDF_SPACE_EM = 0.3;
export const MARGIN = 50;

const advance = (char: string) => (char === " " ? SPACE_EM : LETTER_EM) * SIZE;
export const widthOf = (text: string) => {
  let width = 0;
  for (const char of text) {
    width += advance(char);
  }
  return width;
};

/** Text drawn on one baseline: left to right from `x`, or, for text set
 *  right to left, leftwards from `x` in logical order. */
export type Fragment = {
  text: string;
  x: number;
  baseline: number;
  direction?: "rtl";
};

const glyphsOf = ({ text, x, baseline, direction }: Fragment) => {
  let pen = x;
  return Array.from(text, (char): ExtractedPdfChar => {
    const width = advance(char);
    const left = direction === "rtl" ? pen - width : pen;
    pen = direction === "rtl" ? pen - width : pen + width;
    return {
      char,
      baseline,
      fontSize: SIZE,
      bbox: { x: left, y: baseline - 0.2 * SIZE, width, height: SIZE },
    };
  });
};

export const rightToLeft = (
  fragment: Omit<Fragment, "direction">,
): Fragment => ({
  ...fragment,
  direction: "rtl",
});

const leftOf = (fragment: Fragment) =>
  fragment.direction === "rtl"
    ? fragment.x - widthOf(fragment.text)
    : fragment.x;

/**
 * One LibPDF line from fragments on (nearly) one baseline: glyphs by
 * position, or right to left for text set that way, with the space LibPDF
 * inserts between glyphs that stand apart.
 */
const libpdfLine = (fragments: readonly Fragment[]): ExtractedPdfChar[] => {
  const setRightToLeft = fragments.every(
    ({ direction }) => direction === "rtl",
  );
  const ordered = fragments.toSorted((a, b) =>
    setRightToLeft ? leftOf(b) - leftOf(a) : leftOf(a) - leftOf(b),
  );
  const chars: ExtractedPdfChar[] = [];
  for (const fragment of ordered) {
    const glyphs = glyphsOf(fragment);
    const previous = chars.at(-1);
    const next = glyphs.at(0);
    if (previous !== undefined && next !== undefined) {
      const from = setRightToLeft
        ? next.bbox.x + next.bbox.width
        : previous.bbox.x + previous.bbox.width;
      const to = setRightToLeft ? previous.bbox.x : next.bbox.x;
      if (to - from > LIBPDF_SPACE_EM * SIZE) {
        chars.push({
          char: " ",
          baseline: (previous.baseline + next.baseline) / 2,
          fontSize: SIZE,
          bbox: { ...previous.bbox, x: from, width: to - from },
        });
      }
    }
    chars.push(...glyphs);
  }
  return chars;
};

/** A page as LibPDF reads it: fragments within its baseline tolerance share
 *  a line, lines top to bottom. */
export const libpdfPage = (
  fragments: readonly Fragment[],
): ExtractedPdfPageText => {
  const lines: { baseline: number; fragments: Fragment[] }[] = [];
  for (const fragment of fragments.toSorted(
    (a, b) => b.baseline - a.baseline,
  )) {
    const line = lines.find(
      ({ baseline }) =>
        Math.abs(baseline - fragment.baseline) <= LIBPDF_BASELINE_TOLERANCE,
    );
    if (line === undefined) {
      lines.push({ baseline: fragment.baseline, fragments: [fragment] });
    } else {
      line.fragments.push(fragment);
    }
  }
  return {
    lines: lines
      .toSorted((a, b) => b.baseline - a.baseline)
      .map((line) => ({ spans: [{ chars: libpdfLine(line.fragments) }] })),
  };
};

/** LibPDF's own page text: its lines joined by "\n". */
export const extractedText = (page: ExtractedPdfPageText) =>
  page.lines
    .map((line) =>
      line.spans.flatMap(({ chars }) => chars.map(({ char }) => char)).join(""),
    )
    .join("\n");
