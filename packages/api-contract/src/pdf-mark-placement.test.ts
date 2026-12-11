import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { readPdfPageGlyphText } from "./pdf-mark-placement";

const coordinate = fc.double({ min: -2000, max: 2000, noNaN: true });

// A glyph as a font descriptor may state it: any descent (zero, positive,
// below the baseline) and any ascent, around an exact baseline and size. A
// box that does not rise above its baseline stands for text turned 180° or
// clockwise.
const glyph = fc
  .record({
    baseline: coordinate,
    fontSize: fc.double({ min: 1, max: 96, noNaN: true }),
    x: coordinate,
    width: fc.double({ min: 0, max: 100, noNaN: true }),
    descentEm: fc.double({ min: -1, max: 1, noNaN: true }),
    heightEm: fc.double({ min: 0, max: 2, noNaN: true }),
  })
  .map(({ baseline, fontSize, x, width, descentEm, heightEm }) => ({
    char: "g",
    baseline,
    fontSize,
    bbox: {
      x,
      y: baseline + descentEm * fontSize,
      width,
      height: heightEm * fontSize,
    },
  }));

const EPSILON = 1e-6;

describe("readPdfPageGlyphText", () => {
  test("an upright glyph box reaches below the baseline; no box shrinks", () => {
    assertProperty(
      "pdf glyph boxes span the nominal band when upright and never shrink",
      fc.property(glyph, (char) => {
        const [box] = readPdfPageGlyphText({
          lines: [{ spans: [{ chars: [char] }] }],
        }).boxesByOffset;
        expect(box).toBeDefined();
        if (box === undefined || box === null) {
          return;
        }
        const upright =
          char.bbox.y + char.bbox.height - char.baseline >= 0.3 * char.fontSize;
        if (upright) {
          // An underline along the box's bottom edge sits under the words.
          expect(box.y).toBeLessThanOrEqual(
            char.baseline - 0.2 * char.fontSize + EPSILON,
          );
          expect(box.y + box.height).toBeGreaterThanOrEqual(
            char.baseline + 0.8 * char.fontSize - EPSILON,
          );
        } else {
          // Turned text: the baseline is not a vertical reference.
          expect(box).toEqual(char.bbox);
        }
        // Never smaller than the stated box: a redaction still covers it.
        expect(box.x).toBe(char.bbox.x);
        expect(box.width).toBe(char.bbox.width);
        expect(box.y).toBeLessThanOrEqual(char.bbox.y + EPSILON);
        expect(box.y + box.height).toBeGreaterThanOrEqual(
          char.bbox.y + char.bbox.height - EPSILON,
        );
        // A box already spanning the band is kept as stated.
        const [again] = readPdfPageGlyphText({
          lines: [{ spans: [{ chars: [{ ...char, bbox: box }] }] }],
        }).boxesByOffset;
        expect(again?.y).toBeCloseTo(box.y, 6);
        expect(again?.height).toBeCloseTo(box.height, 6);
      }),
    );
  });
});
