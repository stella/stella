/**
 * The running header of a Slovak court's own PDFs: from the second page on,
 * the page's number and the decision's docket. The page prints it, not the
 * court's sentence, so it leaves the text and is reported; everything that
 * only looks like it stays.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import {
  NO_SK_OMITTED_LINES,
  parseSkDecisionPdf as uncheckedParseSkDecisionPdf,
} from "@stll/case-law-parsers/sk-courts";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { assertProperty } from "@stll/property-testing";

const parseSkDecisionPdf = guardParser(uncheckedParseSkDecisionPdf);

const DOCKET = "1Test/1/2026";

type Line = { bold?: string | undefined; plain?: string | undefined };

const parse = async (pages: readonly (readonly Line[])[]) => {
  const pdf = new PdfFixture();
  for (const lines of pages) {
    // The parser draws the whole page to read what it shows: as wide as A4,
    // and only as high as its lines.
    const height = 90 + lines.length * 14;
    const page = pdf.addPage({ width: 595, height });
    for (const [index, { bold, plain }] of lines.entries()) {
      const y = height - 62 - index * 14;
      if (bold !== undefined) {
        page.drawText(bold, { x: 72, y, size: 10, font: "Helvetica-Bold" });
      }
      if (plain !== undefined) {
        page.drawText(plain, { x: bold === undefined ? 72 : 100, y, size: 10 });
      }
    }
  }
  let omitted = NO_SK_OMITTED_LINES;
  const { documentAst } = await parseSkDecisionPdf({
    pdfBytes: pdf.bytes(),
    caseNumber: DOCKET,
    ecli: undefined,
    court: "Court",
    decisionDate: undefined,
    decisionType: undefined,
    onOmittedLines: (lines) => {
      omitted = lines;
    },
  });
  return {
    omitted,
    paragraphs: documentAst.blocks.flatMap((block) =>
      block.type === "paragraph"
        ? [{ number: block.number, text: block.plainText }]
        : [],
    ),
  };
};

const RULING: readonly Line[] = [
  { bold: "rozhodol:" },
  { plain: "Súd žalobu zamieta." },
  { bold: "Odôvodnenie" },
];
const FULL_LINE =
  "súd posúdil námietku podľa predložených listín a vyjadrení oboch strán";
const FIRST_LINE = `Napokon ${FULL_LINE}`;
const LAST_LINE = "konania a považoval ju za nedôvodnú.";

describe("a page's running header", () => {
  test("a page turn at any line leaves every paragraph whole", async () => {
    await assertProperty(
      "a page turn at any line leaves every paragraph whole",
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 4 }), {
          minLength: 3,
          maxLength: 6,
        }),
        fc.uniqueArray(fc.nat({ max: 24 }), { minLength: 1, maxLength: 4 }),
        fc.constantFrom(" ", "   "),
        async (lengths, turns, gap) => {
          const paragraphs = lengths.map((length) => [
            FIRST_LINE,
            ...Array.from({ length }, () => FULL_LINE),
            LAST_LINE,
          ]);
          const body = paragraphs.flatMap(([first, ...rest], index) => [
            { bold: `${String(index + 1)}.`, plain: first },
            ...rest.map((plain) => ({ plain })),
          ]);
          const pages: Line[][] = [[...RULING]];
          for (const [index, line] of body.entries()) {
            if (turns.includes(index)) {
              pages.push([{ plain: `${pages.length + 1}${gap}${DOCKET}` }]);
            }
            pages.at(-1)?.push(line);
          }

          const read = await parse(pages);

          expect(read.paragraphs.slice(1)).toEqual(
            paragraphs.map((lines, index) => ({
              number: index + 1,
              text: lines.join(" "),
            })),
          );
          expect(
            read.omitted.pageHeaders.map(({ pageNumber, text }) => ({
              pageNumber,
              text: text.replaceAll(/\s+/gu, " "),
            })),
          ).toEqual(
            pages.slice(1).map((_, index) => ({
              pageNumber: index + 2,
              text: `${String(index + 2)} ${DOCKET}`,
            })),
          );
        },
      ),
      {
        // Every run draws each of its pages twice to read what they show, so
        // the turns that matter are named and fewer are drawn at random.
        numRuns: 40,
        examples: [
          // Lines 0 to 1, 2 to 5 and 6 to 8 are the three paragraphs.
          [[0, 2, 1], [0], " "],
          [[0, 2, 1], [1], " "],
          [[0, 2, 1], [2], "   "],
          [[0, 2, 1], [3], "   "],
          [[0, 2, 1], [5], " "],
          [[0, 2, 1], [8], " "],
          // Pages of one line, and a turn in every paragraph.
          [[0, 2, 1], [3, 4, 5, 6], " "],
          [[0, 2, 1], [1, 4, 7], "   "],
        ],
      },
    );
  });

  test("a heading that opens the page under it stays a heading", async () => {
    const { paragraphs, omitted } = await parse([
      [...RULING, { bold: "1.", plain: "Žalobca podal žalobu." }],
      [
        { plain: `2 ${DOCKET}` },
        { bold: "II. Konanie pred správnym súdom" },
        { bold: "2.", plain: "Žalovaný sa vyjadril." },
        { bold: "3.", plain: "Súd vykonal dokazovanie." },
      ],
    ]);
    expect(omitted.pageHeaders).toHaveLength(1);
    expect(paragraphs.slice(1)).toEqual([
      { number: 1, text: "Žalobca podal žalobu." },
      { number: 2, text: "Žalovaný sa vyjadril." },
      { number: 3, text: "Súd vykonal dokazovanie." },
    ]);
  });

  const opening = { bold: "1.", plain: "Žalobca podal žalobu." };
  const closing = { plain: "Súd vykonal dokazovanie." };
  test.each<{ kind: string; text: string; pages: (line: Line) => Line[][] }>([
    {
      kind: "another docket",
      text: "2 1Test/2/2026",
      pages: (line) => [
        [...RULING, opening],
        [line, closing],
      ],
    },
    {
      kind: "another page's number",
      text: `3 ${DOCKET}`,
      pages: (line) => [
        [...RULING, opening],
        [line, closing],
      ],
    },
    {
      kind: "the docket alone",
      text: DOCKET,
      pages: (line) => [
        [...RULING, opening],
        [line, closing],
      ],
    },
    {
      kind: "more words on the line",
      text: `2 ${DOCKET} zo dňa`,
      pages: (line) => [
        [...RULING, opening],
        [line, closing],
      ],
    },
    {
      kind: "the middle of a page",
      text: `2 ${DOCKET}`,
      pages: (line) => [
        [...RULING, opening],
        [closing, line, closing],
      ],
    },
    {
      kind: "the first page",
      text: `1 ${DOCKET}`,
      pages: (line) => [[line, ...RULING, opening]],
    },
  ])("$kind is text", async ({ text, pages }) => {
    const { paragraphs, omitted } = await parse(pages({ plain: text }));
    expect(omitted.pageHeaders).toEqual([]);
    expect(paragraphs.map((paragraph) => paragraph.text).join(" ")).toContain(
      text,
    );
  });
});
