/**
 * Pages in the shape LibPDF's `PDFPage.extractText()` returns, built from
 * text placed on a page, for tests of what reads that shape.
 */

import { maxOf, minOf, pushEach } from "@stll/collections";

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
 *  right to left, leftwards from `x` in logical order; or, with `angle`,
 *  turned that many degrees counterclockwise about its start. */
export type Fragment = {
  text: string;
  x: number;
  baseline: number;
  direction?: "rtl";
  angle?: number;
  size?: number;
};

/** A turned glyph's box is the upright box's corners, turned, bounded
 *  along the axes; its baseline is where its origin lands. */
const turnedGlyphsOf = ({
  text,
  x,
  baseline,
  angle,
  size,
}: Fragment & { angle: number; size: number }) => {
  const radians = (angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const scale = size / SIZE;
  let pen = 0;
  return Array.from(text, (char): ExtractedPdfChar => {
    const width = advance(char) * scale;
    const corners = [
      [pen, -0.2 * size],
      [pen + width, -0.2 * size],
      [pen + width, 0.8 * size],
      [pen, 0.8 * size],
    ].map(([u = 0, v = 0]) => ({
      x: x + u * cos - v * sin,
      y: baseline + u * sin + v * cos,
    }));
    const xs = corners.map((corner) => corner.x);
    const ys = corners.map((corner) => corner.y);
    const left = minOf(xs);
    const bottom = minOf(ys);
    const glyph = {
      char,
      baseline: baseline + pen * sin,
      fontSize: size,
      bbox: {
        x: left,
        y: bottom,
        width: maxOf(xs) - left,
        height: maxOf(ys) - bottom,
      },
    };
    pen += width;
    return glyph;
  });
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

/** Glyphs LibPDF reads as one run: on one baseline, the pen moving on. */
type Run = {
  baseline: number;
  glyphs: readonly ExtractedPdfChar[];
  rightToLeft: boolean;
};

const leftOf = ({ glyphs }: Run) => minOf(glyphs.map(({ bbox }) => bbox.x));

/**
 * One LibPDF line from runs on (nearly) one baseline: by position, or right
 * to left for text set that way, with the space LibPDF inserts between
 * glyphs that stand apart.
 */
const libpdfLine = (runs: readonly Run[]): ExtractedPdfChar[] => {
  const setRightToLeft = runs.every((run) => run.rightToLeft);
  const ordered = runs.toSorted((a, b) =>
    setRightToLeft ? leftOf(b) - leftOf(a) : leftOf(a) - leftOf(b),
  );
  const chars: ExtractedPdfChar[] = [];
  for (const { glyphs } of ordered) {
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
    pushEach(chars, glyphs);
  }
  return chars;
};

/** A fragment's runs: one, or one per glyph for text turned, whose glyphs
 *  each stand on a baseline of their own. */
const runsOf = (fragment: Fragment): Run[] => {
  if (fragment.angle === undefined) {
    return [
      {
        baseline: fragment.baseline,
        glyphs: glyphsOf(fragment),
        rightToLeft: fragment.direction === "rtl",
      },
    ];
  }
  return turnedGlyphsOf({
    ...fragment,
    angle: fragment.angle,
    size: fragment.size ?? SIZE,
  }).map((glyph) => ({
    baseline: glyph.baseline,
    glyphs: [glyph],
    rightToLeft: false,
  }));
};

/** A page as LibPDF reads it: runs within its baseline tolerance share a
 *  line, lines top to bottom, every glyph numbered in drawing order. */
export const libpdfPage = (
  fragments: readonly Fragment[],
): ExtractedPdfPageText => {
  let sequence = 0;
  const runs = fragments.flatMap(runsOf).map((run) => ({
    ...run,
    glyphs: run.glyphs.map((glyph) => {
      sequence += 1;
      return { ...glyph, sequenceIndex: sequence };
    }),
  }));
  const lines: { baseline: number; runs: Run[] }[] = [];
  for (const run of runs.toSorted((a, b) => b.baseline - a.baseline)) {
    const line = lines.find(
      ({ baseline }) =>
        Math.abs(baseline - run.baseline) <= LIBPDF_BASELINE_TOLERANCE,
    );
    if (line === undefined) {
      lines.push({ baseline: run.baseline, runs: [run] });
    } else {
      line.runs.push(run);
    }
  }
  return {
    lines: lines
      .toSorted((a, b) => b.baseline - a.baseline)
      .map((line) => ({ spans: [{ chars: libpdfLine(line.runs) }] })),
  };
};

/** LibPDF's own page text: its lines joined by "\n". */
export const extractedText = (page: ExtractedPdfPageText) =>
  page.lines
    .map((line) =>
      line.spans.flatMap(({ chars }) => chars.map(({ char }) => char)).join(""),
    )
    .join("\n");
