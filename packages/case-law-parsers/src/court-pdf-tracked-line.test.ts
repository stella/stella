import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { readTrackedLine } from "@stll/case-law-parsers/court-pdf-text";
import type { PdfTextLine } from "@stll/case-law-parsers/court-pdf-text";
import { assertProperty } from "@stll/property-testing";

/** A glyph as the reader lays it out: the character, its left edge and width. */
type Glyph = readonly [char: string, x: number, width: number];
type SpanShape = { font: string; size: number; glyphs: readonly Glyph[] };

const lineOf = (spans: readonly SpanShape[]): PdfTextLine => {
  const built = spans.map(({ font, size, glyphs }) => {
    const chars = glyphs.map(([char, x, width]) => ({
      char,
      bbox: { x, y: 0, width, height: size },
      fontSize: size,
      fontName: font,
      baseline: 0,
    }));
    const left = Math.min(...glyphs.map(([, x]) => x));
    const right = Math.max(...glyphs.map(([, x, width]) => x + width));
    return {
      text: glyphs.map(([char]) => char).join(""),
      bbox: { x: left, y: 0, width: right - left, height: size },
      chars,
      fontSize: size,
      fontName: font,
    };
  });
  return {
    text: built.map((span) => span.text).join(""),
    bbox: { x: 0, y: 0, width: 0, height: 0 },
    spans: built,
    baseline: 0,
  };
};

// The glyphs extracted from a letter-spaced heading whose accented letters
// come from a second font, each followed by a space glyph drawn over it.
const BOLD = "TimesNewRomanPS-BoldMT";
const ACCENTS = "GAHGPA+TimesNewRomanPS-BoldMT";
const SPACED_HEADING = lineOf([
  {
    font: BOLD,
    size: 12,
    glyphs: [
      ["O", 250.98, 9.34],
      ["d", 263.34, 6.67],
    ],
  },
  { font: ACCENTS, size: 12, glyphs: [["ů", 273, 6.67]] },
  { font: BOLD, size: 12, glyphs: [[" ", 273.04, 3]] },
  { font: "Times-Roman", size: 12, glyphs: [[" ", 279.67, 3]] },
  {
    font: BOLD,
    size: 12,
    glyphs: [
      ["v", 282.66, 6],
      ["o", 291.66, 6],
      ["d", 300.65, 6.67],
      ["n", 310.32, 6.67],
    ],
  },
  { font: ACCENTS, size: 12, glyphs: [["ě", 319.98, 5.32]] },
  { font: BOLD, size: 12, glyphs: [[" ", 319.98, 3]] },
  { font: "Times-Roman", size: 12, glyphs: [[" ", 325.3, 3]] },
  {
    font: BOLD,
    size: 12,
    glyphs: [
      ["n", 328.32, 6.67],
      ["í", 338, 3.34],
      [" ", 344.34, 3],
    ],
  },
]);

// Text set solid with narrow word gaps: "G", "a" and "I" are three words.
const NARROW_WORD_GAPS = lineOf([
  {
    font: "Times_New_Roman",
    size: 9.5955,
    glyphs: [
      ["c", 148.1, 4.19],
      ["h", 152.29, 4.8],
      ["G", 159.95, 6.89],
      [" ", 166.84, 2.91],
      ["a", 169.74, 4.19],
      ["I", 176.77, 3.09],
      [" ", 179.86, 2.91],
      ["p", 182.77, 4.8],
    ],
  },
]);

// Text set solid with an accented letter from a second font and a doubled
// word gap after a one-letter word.
const SOLID_WITH_ACCENT = lineOf([
  {
    font: "Times-Roman",
    size: 12,
    glyphs: [
      ["l", 197.53, 3.33],
      ["a", 200.89, 5.32],
      ["d", 206.17, 6],
    ],
  },
  { font: "HSAEUE+TimesNewRoman", size: 12, glyphs: [["ů", 213.84, 6]] },
  {
    font: "Times-Roman",
    size: 12,
    glyphs: [
      [" ", 219.84, 3],
      ["a", 222.84, 5.32],
      [" ", 228.12, 3],
      [" ", 231.12, 3],
      ["n", 234.12, 6],
      ["a", 240.12, 5.32],
    ],
  },
]);

describe("readTrackedLine", () => {
  test("reads a letter-spaced word whose stray spaces overlap its letters", () => {
    const line = readTrackedLine(SPACED_HEADING);
    expect(line.text).toBe("Odůvodnění ");
    expect(line.spans.map((span) => span.text)).toEqual([
      "Od",
      "ů",
      "vodn",
      "ě",
      "ní ",
    ]);
  });

  test("keeps the space drawn in the gap when the tracking has one", () => {
    // Every letter is followed by one space; after "C" a second
    // space is drawn over the letter itself.
    const line = readTrackedLine(
      lineOf([
        {
          font: BOLD,
          size: 12,
          glyphs: [
            ["A", 0, 6],
            [" ", 6, 3],
            ["B", 10, 6],
            [" ", 16, 3],
            ["C", 20, 6],
            [" ", 21, 3],
            [" ", 26, 3],
            ["D", 30, 6],
            [" ", 36, 3],
            ["E", 40, 6],
          ],
        },
      ]),
    );
    expect(line.text).toBe("A B C D E");
    const blanks = line.spans
      .flatMap((span) => span.chars)
      .filter((char) => char.char === " ");
    expect(blanks.map((char) => char.bbox.x)).toEqual([6, 16, 26, 36]);
  });

  test.each([
    ["narrow word gaps", NARROW_WORD_GAPS],
    ["an accent font in solid text", SOLID_WITH_ACCENT],
    [
      "letters without width",
      lineOf([
        {
          font: BOLD,
          size: 12,
          glyphs: [
            ["a", 0, 0],
            ["b", 6, 6],
            [" ", 11, 3],
            ["c", 18, 0],
            ["d", 24, 6],
          ],
        },
      ]),
    ],
  ])("keeps the words of %s apart", (_, input) => {
    expect(readTrackedLine(input)).toBe(input);
  });

  test("leaves a line alone when no space is drawn over a letter", async () => {
    const glyph = fc.record({
      blank: fc.boolean(),
      width: fc.double({ min: 1, max: 10, noNaN: true }),
      advance: fc.double({ min: 0, max: 8, noNaN: true }),
    });
    await assertProperty(
      "leaves a line alone when no space is drawn over a letter",
      fc.property(fc.array(glyph, { maxLength: 24 }), (shapes) => {
        let x = 0;
        const glyphs = shapes.map(({ blank, width, advance }): Glyph => {
          const at = x;
          // Every glyph starts where the one before it ends, or later.
          x += width + advance;
          return [blank ? " " : "a", at, width];
        });
        const input = lineOf([{ font: "Font", size: 12, glyphs }]);
        expect(readTrackedLine(input)).toBe(input);
      }),
    );
  });
});
