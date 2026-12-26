import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  compareMarksInReadingOrder,
  DETACHED_REASON,
  placeMark,
  readPdfPageAnchorText,
  readPdfPageGlyphText,
} from "./pdf-mark-placement";
import type {
  MarkAnchor,
  MarkPageText,
  PdfPageAnchorText,
} from "./pdf-mark-placement";
import {
  extractedText,
  libpdfPage,
  MARGIN,
  SIZE,
  widthOf,
} from "./pdf-page-lines.fixtures";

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
  test("an upright glyph box reaches below the baseline; no box shrinks", async () => {
    await assertProperty(
      "an upright glyph box reaches below the baseline; no box shrinks",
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

/** Stands in for the page text's sha256: any injective digest will do. */
const digest = (text: string) => `digest:${text}`;

const markPageOf = ({
  lineOrder,
  ...page
}: PdfPageAnchorText): MarkPageText => ({
  ...page,
  sha256: digest(page.text),
  lineOrder:
    lineOrder === null
      ? null
      : { ...lineOrder, sha256: digest(lineOrder.text) },
});

describe("a mark made on a page in columns before it was read in reading order", () => {
  const RIGHT_COLUMN_OFFSET = 240;
  const FIRST_BASELINE = 700;
  const left = [
    "The authority shall notify the parties",
    "within thirty days of receipt of the",
    "request and state the measures taken.",
  ];
  const right = [
    "A member state may refer the matter",
    "to the court where the authority does",
    "not act within the period referred to.",
  ];
  const page = libpdfPage(
    [left, right].flatMap((texts, column) =>
      texts.map((text, row) => ({
        text,
        x: MARGIN + column * RIGHT_COLUMN_OFFSET,
        baseline: FIRST_BASELINE - row * 12,
      })),
    ),
  );
  // Offsets into LibPDF's own text, which joins the columns line by line: a
  // quote from the end of one column's line into the other column's.
  const legacy = extractedText(page);
  const quote = "the parties A member state";
  const startOffset = legacy.indexOf(quote);
  const anchorOn = (fieldId: string): MarkAnchor => ({
    fieldId,
    pageNumber: 1,
    startOffset,
    endOffset: startOffset + quote.length,
    quote,
    pageTextSha256: digest(legacy),
  });
  const read = readPdfPageAnchorText(page);

  test.each(["libpdf-reading-utf16-v1", "unknown"])(
    "does not interpret %s as legacy line order",
    (pdfOffsetVersion) => {
      expect(
        placeMark({
          anchor: { ...anchorOn("other"), pdfOffsetVersion },
          page: markPageOf(read),
          pagesRead: true,
          viewedFieldId: "this",
        }).type,
      ).toBe("detached");
    },
  );

  test("the page now reads otherwise and the quote is not in it", () => {
    expect(startOffset).toBeGreaterThan(0);
    expect(read.text).not.toBe(legacy);
    expect(read.text).not.toContain(quote);
    expect(read.lineOrder?.text).toBe(legacy);
  });

  test.each([
    ["this file", "field-of-this-version"],
    ["another version that reads the same", "field-of-another-version"],
  ])("is placed on its words as before, on %s", (_label, fieldId) => {
    const placement = placeMark({
      anchor: anchorOn(fieldId),
      page: markPageOf(read),
      pagesRead: true,
      viewedFieldId: "field-of-this-version",
    });
    // One box over the first row, as the words were marked: from "the
    // parties" at the end of the left column's line, across the gutter, to
    // the end of "A member state" in the right column; glyph boxes span 0.2
    // em below the baseline to 0.8 em above it.
    const from = MARGIN + widthOf("The authority shall notify ");
    const to = MARGIN + RIGHT_COLUMN_OFFSET + widthOf("A member state");
    if (placement.type !== "placed") {
      panic(`expected a placed mark, got ${placement.type}`);
    }
    expect(placement.range).toEqual({
      start: startOffset,
      end: startOffset + quote.length,
    });
    expect(placement.boxes.length).toBe(1);
    const box = placement.boxes.at(0);
    expect(box?.x).toBeCloseTo(from, 6);
    expect(box?.width).toBeCloseTo(to - from, 6);
    expect(box?.y).toBeCloseTo(FIRST_BASELINE - 0.2 * SIZE, 6);
    expect(box?.height).toBeCloseTo(SIZE, 6);
  });

  test("marks made on either order sort by where they are read", () => {
    const markOn = (id: string, pageText: string, words: string) => {
      const at = pageText.indexOf(words);
      expect(at).toBeGreaterThanOrEqual(0);
      return {
        id,
        pageNumber: 1,
        startOffset: at,
        placement: placeMark({
          anchor: {
            fieldId: "field-of-this-version",
            pageNumber: 1,
            startOffset: at,
            endOffset: at + words.length,
            quote: words,
            pageTextSha256: digest(pageText),
          },
          page: markPageOf(read),
          pagesRead: true,
          viewedFieldId: "field-of-this-version",
        }),
      };
    };
    const marks = [
      markOn("line order: A member state", legacy, "A member state"),
      markOn("reading order: not act within", read.text, "not act within"),
      markOn("line order: within thirty days", legacy, "within thirty days"),
      markOn(
        "reading order: request and state",
        read.text,
        "request and state",
      ),
    ];
    const [memberState] = marks;
    expect(memberState?.placement).toMatchObject({
      type: "placed",
      readingOffset: read.text.indexOf("A member state"),
    });
    // The stored offsets index two different texts: by them alone the right
    // column's first words would come first.
    expect(
      marks.toSorted((a, b) => a.startOffset - b.startOffset).at(0)?.id,
    ).toBe("line order: A member state");
    expect(
      marks.toSorted(compareMarksInReadingOrder).map(({ id }) => id),
    ).toEqual([
      "line order: within thirty days",
      "reading order: request and state",
      "line order: A member state",
      "reading order: not act within",
    ]);
  });

  test("without the line order, the mark on another version is detached", () => {
    expect(
      placeMark({
        anchor: anchorOn("field-of-another-version"),
        page: markPageOf({ ...read, lineOrder: null }),
        pagesRead: true,
        viewedFieldId: "field-of-this-version",
      }),
    ).toEqual({ type: "detached", reason: DETACHED_REASON.otherVersion });
  });
});

describe("a mark whose page now reads differently, on words the page repeats", () => {
  // "notice" stands in the right column's first line and the left
  // column's last: in LibPDF's line order the right one comes first, in
  // reading order the left one.
  const left = [
    "The authority shall notify the parties",
    "within thirty days of receipt of the",
    "notice and state the measures taken.",
  ];
  const right = [
    "The notice is sent to the court where",
    "the authority does not act within the",
    "period referred to in the first part.",
  ];
  const page = libpdfPage(
    [left, right].flatMap((texts, column) =>
      texts.map((text, row) => ({
        text,
        x: MARGIN + column * 240,
        baseline: 700 - row * 12,
      })),
    ),
  );
  const read = readPdfPageAnchorText(page);
  const lineOrder = read.lineOrder ?? panic("expected a page in columns");
  const quote = "notice";
  const anchorAt = (startOffset: number): MarkAnchor => ({
    fieldId: "field-of-this-version",
    pageNumber: 1,
    startOffset,
    endOffset: startOffset + quote.length,
    quote,
    pageTextSha256: digest("the page as an earlier extractor read it"),
  });
  const placeAt = (startOffset: number) =>
    placeMark({
      anchor: anchorAt(startOffset),
      page: markPageOf(read),
      pagesRead: true,
      viewedFieldId: "field-of-this-version",
    });
  const rightInLineOrder = lineOrder.text.indexOf(quote);
  const leftInLineOrder = lineOrder.text.lastIndexOf(quote);
  const leftInReading = read.text.indexOf(quote);
  const rightInReading = read.text.lastIndexOf(quote);

  test("the occurrences swap places between the orders", () => {
    expect(rightInLineOrder).toBeLessThan(leftInLineOrder);
    expect(leftInReading).toBeLessThan(rightInReading);
    expect(lineOrder.readingOffsetByOffset.at(rightInLineOrder)).toBe(
      rightInReading,
    );
    // Taken as a reading offset, the line order's offset of the right
    // column's word lies nearer the left column's.
    expect(Math.abs(leftInReading - rightInLineOrder)).toBeLessThan(
      Math.abs(rightInReading - rightInLineOrder),
    );
  });

  test.each([
    [
      "marked in line order, the right column's",
      () => rightInLineOrder,
      () => rightInReading,
    ],
    [
      "marked in line order, the left column's",
      () => leftInLineOrder,
      () => leftInReading,
    ],
    [
      "marked in reading order, the left column's",
      () => leftInReading,
      () => leftInReading,
    ],
    [
      "marked in reading order, the right column's",
      () => rightInReading,
      () => rightInReading,
    ],
  ])("finds the word %s", (_label, storedOffset, readsAt) => {
    expect(placeAt(storedOffset())).toMatchObject({
      type: "placed",
      readingOffset: readsAt(),
    });
  });
});

test("historical ranges match by digest or unique words, never by proximity", () => {
  const anchor = {
    fieldId: "f",
    pageNumber: 1,
    quote: "x",
    startOffset: 2,
    endOffset: 3,
    pageTextSha256: "same",
  };
  const box = { x: 10, y: 15, width: 4, height: 12 };
  const page = {
    text: "x x",
    sha256: "same",
    boxesByOffset: [box, null, { ...box, x: 90 }],
    lineOrder: null,
  };
  const options = { viewedFieldId: "f", pagesRead: true };
  const current = "darkline-utf16-v2" as const;
  const darkline = { ...page, pdfOffsetVersion: current };
  expect(
    placeMark({
      ...options,
      page: darkline,
      anchor: { ...anchor, pdfOffsetVersion: current },
    }),
  ).toMatchObject({ type: "placed", boxes: [{ ...box, x: 90 }] });
  expect(
    placeMark({
      ...options,
      page,
      anchor: { ...anchor, pdfOffsetVersion: current },
    }).type,
  ).toBe("detached");
  for (const old of [
    anchor,
    { ...anchor, pdfOffsetVersion: "libpdf-reading-utf16-v1" },
  ]) {
    expect(
      placeMark({ ...options, page: darkline, anchor: old }),
    ).toMatchObject({ type: "placed", boxes: [{ ...box, x: 90 }] });
    const changed = { ...old, pageTextSha256: "different" };
    expect(
      placeMark({ ...options, page: darkline, anchor: changed }).type,
    ).toBe("detached");
    expect(
      placeMark({
        ...options,
        page: { ...darkline, text: "x y" },
        anchor: changed,
      }),
    ).toMatchObject({ type: "placed", boxes: [box] });
    expect(
      placeMark({
        ...options,
        viewedFieldId: "other",
        page: { ...darkline, text: "x y" },
        anchor: changed,
      }).type,
    ).toBe("detached");
  }
});
