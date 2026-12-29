import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  DETACHED_REASON,
  placeMark,
  unpackPageGlyphs,
} from "@stll/api-contract/pdf-mark-placement";
import type { MarkAnchor } from "@stll/api-contract/pdf-mark-placement";
import {
  DARKLINE_OFFSET_VERSION,
  PDF_OFFSET_VERSION,
} from "@stll/api-contract/pdf-page-lines";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { assertProperty } from "@stll/property-testing";

import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import {
  pdfPageTextSha256,
  readIsolatedMarkPages,
  readPdfGlyphPages,
} from "@/api/lib/files/pdf-page-text";
import {
  readIsolatedPdfLayoutPages,
  readVerificationPages,
} from "@/api/lib/files/pdf-text-lines";
import { placeDocumentSpans } from "@/api/lib/legal-search/reader-annotations/matter-document.logic";

const SIZE = 10;
const MARGIN = 50;
const COLUMN_WIDTH = 230;
const WORDS = [
  "the",
  "court",
  "shall",
  "notify",
  "parties",
  "within",
  "thirty",
  "days",
  "of",
  "receipt",
  "member",
  "state",
  "authority",
  "contract",
  "provision",
] as const;

/** Words up to `maxChars` and at least `minChars` long (Helvetica at 10 pt
 *  sets about 5 pt a character). */
const lineArb = (minChars: number, maxChars: number) =>
  fc
    .array(fc.constantFrom(...WORDS), { minLength: 12, maxLength: 16 })
    .map((words) => {
      let text = "";
      for (const word of words) {
        const next = text === "" ? word : `${text} ${word}`;
        if (next.length > maxChars) {
          break;
        }
        text = next;
      }
      return text.padEnd(minChars, ".");
    });

type Draw = {
  text: string;
  x: number;
  y: number;
  /** Degrees counterclockwise. */
  angle?: number;
  size?: number;
};

/**
 * A title across two columns whose lines are spaced differently, so their
 * baselines drift apart, a footnote and a page number, drawn in the order
 * they are read.
 */
const columnPageArb = fc
  .record({
    left: fc.array(lineArb(40, 44), { minLength: 4, maxLength: 12 }),
    right: fc.array(lineArb(40, 44), { minLength: 4, maxLength: 12 }),
    leftPitch: fc.double({ min: 11, max: 14, noNaN: true }),
    rightPitch: fc.double({ min: 11, max: 14, noNaN: true }),
    rightOffset: fc.double({ min: -4, max: 4, noNaN: true }),
  })
  .map(({ left, right, leftPitch, rightPitch, rightOffset }) => {
    const draws: Draw[] = [
      {
        text: "REGULATION ON CROSS BORDER SERVICE OF DOCUMENTS",
        x: 180,
        y: 740,
      },
      ...left.map((text, row) => ({
        text,
        x: MARGIN,
        y: 700 - row * leftPitch,
      })),
      ...right.map((text, row) => ({
        text,
        x: MARGIN + COLUMN_WIDTH + 20,
        y: 700 + rightOffset - row * rightPitch,
      })),
      { text: "1 Official Journal, page 12.", x: MARGIN, y: 500 },
      { text: "7", x: 298, y: 40 },
    ];
    return draws;
  });

/** A one-page PDF drawing each text in the order given. */
const pdfOf = async (draws: readonly Draw[]) => {
  const pdf = new PdfFixture();
  const page = pdf.addPage({ width: 600, height: 800 });
  for (const { text, x, y, angle, size } of draws) {
    page.drawText(text, {
      x,
      y,
      size: size ?? SIZE,
      ...(angle === undefined ? {} : { rotate: angle }),
    });
  }
  return pdf.bytes();
};

/** The first page as the viewer indexes it: its text and a box per unit. */
const viewerPageOf = async (draws: readonly Draw[]) => {
  const pdf = (await openDarklineDocument(await pdfOf(draws))).unwrap();
  try {
    return pdf.glyphs(0).unwrap();
  } finally {
    pdf.close();
  }
};

/** Text turned on the page, drawn under or over the rest. */
const turnedArb = fc.record({
  under: fc.boolean(),
  draws: fc.subarray([
    { text: "DRAFT", x: 150, y: 450, angle: 45, size: 60 },
    { text: "Page 3 of 12", x: 30, y: 600, angle: 90, size: 8 },
  ]),
});

describe("the text a mark's offsets index", () => {
  test("columns read as drawn, each letter once and boxed, whatever is turned beside them", async () => {
    const letters = (text: string) =>
      text.replaceAll(/\s/gu, "").split("").toSorted();
    await assertProperty(
      "columns read as drawn, each letter once and boxed, whatever is turned beside them",
      fc.asyncProperty(columnPageArb, turnedArb, async (level, turned) => {
        const all = turned.under
          ? [...turned.draws, ...level]
          : [...level, ...turned.draws];
        const { text, boxes } = await viewerPageOf(all);
        const { boxesByOffset } = unpackPageGlyphs({ text, boxes });
        const own = level.map((draw) => draw.text).join("\n");
        // Nothing turned stands between two lines, where it would break a quote.
        expect(text).toContain(own);
        expect(letters(text)).toEqual(
          letters(all.map((draw) => draw.text).join("")),
        );
        const unboxed = text
          .split("")
          .filter(
            (letter, index) => /\S/u.test(letter) && !boxesByOffset[index],
          );
        expect(unboxed).toEqual([]);
        let offset = text.indexOf(own);
        for (const { text: line, x, y } of level) {
          expect(boxesByOffset[offset]?.x).toBeCloseTo(x, 3);
          let left = 0;
          for (const [index, letter] of line.split("").entries()) {
            if (letter === " ") {
              continue;
            }
            const box =
              boxesByOffset[offset + index] ?? panic("A letter has no box");
            expect(box.x).toBeGreaterThan(left);
            left = box.x;
            // An underline along the box's bottom edge sits under the words.
            expect(box.y).toBeLessThan(y - 0.15 * SIZE);
            expect(box.y + box.height).toBeGreaterThan(y + 0.7 * SIZE);
          }
          offset += line.length + 1;
        }
      }),
    );
  });

  test("accents stay on their letters and columns set right to left read from the right", async () => {
    const accents = "Příliš žluťoučký kůň úpěl ďábelské ódy";
    const right = ["הקונה ישלם את", "המחיר במלואו"];
    const left = ["הצד הראשון ימסור", "את הסחורה בזמן"];
    // A PDF draws such a line from its left end: its last letter first.
    const asDrawn = (text: string) => text.split("").toReversed().join("");
    const columnAt = (x: number) => (text: string, row: number) => ({
      text: asDrawn(text),
      x,
      y: 700 - row * 13,
    });
    expect((await viewerPageOf([{ text: accents, x: 50, y: 700 }])).text).toBe(
      accents,
    );
    expect(
      (
        await viewerPageOf([
          ...right.map(columnAt(320)),
          ...left.map(columnAt(50)),
        ])
      ).text,
    ).toBe([...right, ...left].join("\n"));
  });
});

describe("a mark on a page Darkline reads", () => {
  const LINES = [
    "The seller notifies the buyer in writing.",
    "Within ten days the buyer pays the price.",
  ];
  const TEXT = LINES.join("\n");
  const SECOND_BUYER = TEXT.lastIndexOf("the buyer");
  const placeOn = async (stored: Partial<MarkAnchor>) => {
    const glyphs = await viewerPageOf(
      LINES.map((text, row) => ({ text, x: MARGIN, y: 700 - row * 14 })),
    );
    expect(glyphs.text).toBe(TEXT);
    const quote = stored.quote ?? "the buyer";
    const startOffset = stored.startOffset ?? SECOND_BUYER;
    return placeMark({
      anchor: {
        fieldId: "this file",
        pageNumber: 1,
        startOffset,
        endOffset: startOffset + quote.length,
        quote,
        pageTextSha256: pdfPageTextSha256(TEXT),
        ...stored,
      },
      page: {
        ...unpackPageGlyphs(glyphs),
        sha256: pdfPageTextSha256(glyphs.text),
        pdfOffsetVersion: DARKLINE_OFFSET_VERSION,
      },
      pagesRead: true,
      viewedFieldId: "this file",
    });
  };
  const readOtherwise = pdfPageTextSha256("the page as it was read before");

  describe.each([
    ["without a version", null],
    ["of the earlier extractor", PDF_OFFSET_VERSION],
  ])("made %s", (_label, pdfOffsetVersion) => {
    test("keeps its offsets where the page reads the same, on any version of the file", async () => {
      for (const fieldId of ["this file", "another version"]) {
        const placement = await placeOn({ pdfOffsetVersion, fieldId });
        // The words stand there twice; only the offset tells which.
        expect(placement).toMatchObject({
          type: "placed",
          range: { start: SECOND_BUYER, end: SECOND_BUYER + 9 },
          boxes: [{ y: expect.closeTo(700 - 14 - 0.22 * SIZE, 1) }],
        });
      }
    });

    test("follows words the page has once, and only those", async () => {
      const changed = { pdfOffsetVersion, pageTextSha256: readOtherwise };
      // Also where the page reads the same but other words stand at the offsets.
      for (const pageTextSha256 of [readOtherwise, pdfPageTextSha256(TEXT)]) {
        expect(
          await placeOn({
            pdfOffsetVersion,
            pageTextSha256,
            quote: "pays the price",
            startOffset: 0,
          }),
        ).toMatchObject({
          type: "placed",
          range: { start: TEXT.indexOf("pays the price") },
        });
      }
      for (const quote of ["the buyer", "the carrier"]) {
        expect(await placeOn({ ...changed, quote })).toEqual({
          type: "detached",
          reason: DETACHED_REASON.textChanged,
        });
      }
      expect(
        await placeOn({
          ...changed,
          quote: "pays the price",
          fieldId: "another version",
        }),
      ).toEqual({ type: "detached", reason: DETACHED_REASON.otherVersion });
    });
  });

  test("made with Darkline follows repeated words to the nearest place", async () => {
    expect(
      await placeOn({
        pdfOffsetVersion: DARKLINE_OFFSET_VERSION,
        pageTextSha256: readOtherwise,
        startOffset: SECOND_BUYER + 3,
      }),
    ).toMatchObject({ type: "placed", range: { start: SECOND_BUYER } });
  });

  test("of a version nobody knows is detached, even where the page reads the same", async () => {
    expect(await placeOn({ pdfOffsetVersion: "unknown" })).toEqual({
      type: "detached",
      reason: DETACHED_REASON.textChanged,
    });
  });
});

test("font recovery follows the book reader's physical pages and column order", async () => {
  const bytes = await pdfOf([
    { text: "Title above both columns", x: 180, y: 740 },
    { text: "Right column", x: 360, y: 700 },
    { text: "Left column", x: 50, y: 700 },
    { text: "Page number", x: 30, y: 600, angle: 90 },
  ]);
  const [book] = (await readIsolatedPdfLayoutPages(bytes, 10_000)).unwrap();
  const [reading] = await readPdfGlyphPages(bytes, new Set([1]));
  expect(reading?.text).toBe(book?.text);
  for (const phrase of [
    "Title above both columns",
    "Left column",
    "Right column",
    "Page number",
  ]) {
    expect(reading?.text.replaceAll(/\s+/gu, " ")).toContain(phrase);
  }
});

test("verification pages keep the viewer's UTF-16 text and one box per line", async () => {
  const pdf = new PdfFixture();
  pdf.addPage({ size: "letter" });
  const page = pdf.addPage({ size: "letter" });
  page.drawText("First line", { x: 70, y: 680, size: 12 });
  page.drawText("Second line", { x: 70, y: 640, size: 12 });
  const bytes = pdf.bytes();
  const pages = (await readVerificationPages(bytes, 10_000)).unwrap();
  const marks = (await readIsolatedMarkPages(bytes, new Set([2]))).unwrap();
  expect(pages).toHaveLength(2);
  expect(pages[1]?.text).toBe("First line\nSecond line");
  expect(pages[1]?.text).toBe(marks[0]?.text);
  expect(pages[1]?.lineBoxes).toHaveLength(2);
  expect(pages[1]?.lineBoxes[0]?.width).toBeGreaterThan(0);
});

test("a mark stored on a page with break marks keeps its place", async () => {
  // `( ) 278` prints a space and steps back over it. A reader of books drops
  // it; a stored mark counts it, and is checked against the whole page's text.
  const pdf = new PdfFixture();
  pdf
    .addPage({ width: 600, height: 800 })
    .operators(
      "BT /Helvetica 12 Tf 50 640 Td [(A one-) ( ) 278 (stop meadow 12/) ( ) 278 (34 ends.)] TJ ET",
    );
  const bytes = pdf.bytes();
  const pages = (await readIsolatedMarkPages(bytes, new Set([1]))).unwrap();
  const placed = placeDocumentSpans({
    pages: new Map(pages.map(({ pageNumber, text }) => [pageNumber, text])),
    spans: [{ pageNumber: 1, startOffset: 12, endOffset: 18, quote: "meadow" }],
  }).unwrap();
  expect(pages[0]?.text).toBe("A one- stop meadow 12/ 34 ends.");
  expect([...placed.pageTextSha256ByAnchorId.values()]).toEqual([
    "3e13a0d6a569f4096d306b190ed6409ba565aad4f208f30ce37fe19857a0aa6c",
  ]);
  const [verified] = (await readVerificationPages(bytes, 10_000)).unwrap();
  expect(verified?.text).toBe(pages[0]?.text);
});
