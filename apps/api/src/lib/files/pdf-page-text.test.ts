import { PDF } from "@libpdf/core";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { readPdfPageAnchorText } from "@stll/api-contract/pdf-mark-placement";
import { assertProperty } from "@stll/property-testing";

import {
  readIsolatedMarkPages,
  readPdfGlyphPages,
  verificationPage,
} from "@/api/lib/files/pdf-page-text";
import type { PdfLineBox } from "@/api/lib/files/pdf-page-text";
import {
  readIsolatedPdfLayoutPages,
  readVerificationPages,
} from "@/api/lib/files/pdf-text-lines";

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
 * baselines drift apart, and what a reader reads: the title, then each
 * column.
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
    const title = "REGULATION ON CROSS BORDER SERVICE OF DOCUMENTS";
    const draws: Draw[] = [
      { text: title, x: 180, y: 740 },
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
    ];
    return { draws, expected: [title, ...left, ...right].join("\n") };
  });

/** A one-page PDF drawing each text in the order given. */
const pdfOf = async (draws: readonly Draw[]) => {
  const pdf = PDF.create();
  const page = pdf.addPage({ width: 600, height: 800 });
  for (const { text, x, y, angle, size } of draws) {
    page.drawText(text, {
      x,
      y,
      size: size ?? SIZE,
      ...(angle === undefined ? {} : { rotate: { angle } }),
    });
  }
  return await pdf.save();
};

// Keep historical anchor fixtures independent of the current reader.
const pageOne = async (bytes: Uint8Array) => {
  const extracted =
    (await PDF.load(bytes)).getPages().at(0)?.extractText() ??
    panic("the fixture has no first page");
  const { text, boxesByOffset } = readPdfPageAnchorText(extracted);
  return verificationPage({
    text,
    boxes: boxesByOffset.flatMap((box) =>
      box ? [box.x, box.y, box.width, box.height] : [0, 0, 0, 0],
    ),
  });
};

describe("historical PDF anchor coordinates", () => {
  test("columns read in order whatever order the PDF draws its text in", async () => {
    await assertProperty(
      "columns read in order whatever order the PDF draws its text in",
      fc.asyncProperty(
        columnPageArb.chain(({ draws, expected }) =>
          fc.record({
            draws: fc.shuffledSubarray(draws, {
              minLength: draws.length,
              maxLength: draws.length,
            }),
            expected: fc.constant(expected),
          }),
        ),
        async ({ draws, expected }) => {
          const page = await pageOne(await pdfOf(draws));
          expect(page.text).toBe(expected);
          expect(page.lineBoxes).toHaveLength(page.text.split("\n").length);
        },
      ),
      { numRuns: 40 },
    );
  });

  describe("under a diagonal watermark and a note up the margin", () => {
    const watermark: Draw = {
      text: "DRAFT",
      x: 150,
      y: 600,
      angle: 45,
      size: 60,
    };
    const marginNote: Draw = {
      text: "Page 3 of 12",
      x: 30,
      y: 600,
      angle: 90,
      size: 8,
    };
    const left = [
      "The seller shall deliver the goods within",
      "thirty days of the order and at the place",
      "named in the contract, packed for carriage",
      "by road and insured at the seller's cost.",
      "Risk passes when the goods are delivered.",
    ];
    const right = [
      "The buyer shall pay the price in full upon",
      "delivery of the goods at the place named",
      "in the contract, by transfer to the account",
      "the seller names in writing before then.",
      "Late payment bears interest at the rate.",
    ];

    test("columns read in columns, the turned text after them", async () => {
      const page = await pageOne(
        await pdfOf([
          ...left.map((text, row) => ({ text, x: MARGIN, y: 700 - row * 12 })),
          ...right.map((text, row) => ({
            text,
            x: MARGIN + COLUMN_WIDTH + 20,
            y: 700 - row * 12,
          })),
          watermark,
          marginNote,
        ]),
      );
      const lines = page.text.split("\n");
      const columns = left.length + right.length;
      expect(lines.slice(0, columns).map((line) => line.trim())).toEqual([
        ...left,
        ...right,
      ]);
      const turned = lines.slice(columns).join("").replace(/\s/gu, "");
      const letters = (text: string) => text.split("").toSorted();
      expect(letters(turned)).toEqual(
        letters(`${watermark.text}${marginNote.text}`.replace(/\s/gu, "")),
      );
      expect(page.lineBoxes).toHaveLength(lines.length);
    });

    test("a page in one column reads exactly as LibPDF reads it", async () => {
      const bytes = await pdfOf([
        ...[...left, ...right].map((text, row) => ({
          text,
          x: MARGIN,
          y: 700 - row * 12,
        })),
        watermark,
        marginNote,
      ]);
      const extracted =
        (await PDF.load(bytes)).getPages().at(0)?.extractText() ??
        panic("the fixture has no first page");
      expect((await pageOne(bytes)).text).toBe(extracted.text);
    });
  });

  test("a page in one column reads as LibPDF reads it", async () => {
    const draws = [
      { text: "Article 4", x: MARGIN, y: 700 },
      {
        text: "1. The authority shall notify the parties within",
        x: MARGIN,
        y: 680,
      },
      { text: "thirty days of receipt of the request.", x: MARGIN, y: 668 },
      { text: "Prague", x: MARGIN, y: 640 },
      { text: "4 May 2023", x: 480, y: 640 },
    ];
    const bytes = await pdfOf(draws);
    const extracted = (await PDF.load(bytes)).getPages().at(0)?.extractText();
    const page = await pageOne(bytes);
    expect(page.text).toBe(extracted?.text ?? "");
    const rounded = (boxes: readonly PdfLineBox[]) =>
      boxes.map(({ x, y, width, height }) =>
        [x, y, width, height].map((value) => value.toFixed(6)),
      );
    expect(rounded(page.lineBoxes)).toEqual(
      rounded((extracted?.lines ?? []).map(({ bbox }) => bbox)),
    );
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
  const pdf = PDF.create();
  pdf.addPage({ size: "letter" });
  const page = pdf.addPage({ size: "letter" });
  page.drawText("First line", { x: 70, y: 680, size: 12 });
  page.drawText("Second line", { x: 70, y: 640, size: 12 });
  const bytes = await pdf.save();
  const pages = (await readVerificationPages(bytes, 10_000)).unwrap();
  const marks = (await readIsolatedMarkPages(bytes, new Set([2]))).unwrap();
  expect(pages).toHaveLength(2);
  expect(pages[1]?.text).toBe("First line\nSecond line");
  expect(pages[1]?.text).toBe(marks[0]?.text);
  expect(pages[1]?.lineBoxes).toHaveLength(2);
  expect(pages[1]?.lineBoxes[0]?.width).toBeGreaterThan(0);
});
