/**
 * What bold type on a Slovak court's page says about a line: a line whose
 * words are bold is set as a heading, a bold number, date or amount before
 * plain words is not. Laid out as real pages, because the parser reads the
 * type off the PDF.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { readPdfTextPages } from "@stll/case-law-parsers/court-pdf-text";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { parseSkDecisionPdf as uncheckedParseSkDecisionPdf } from "@stll/case-law-parsers/sk-courts";
import type { Block } from "@stll/legal-ast/document-ast";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { assertProperty } from "@stll/property-testing";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parseSkDecisionPdf = guardParser(uncheckedParseSkDecisionPdf);

/** One printed line: what it opens with in bold, and the rest in plain type. */
type Line = { bold?: string; plain?: string };

const LEADING = 14;
const LEFT = 72;
const LABEL_WIDTH = 60;

const pdfOf = (lines: readonly Line[]): Uint8Array => {
  const pdf = new PdfFixture();
  const page = pdf.addPage({
    width: 612,
    height: 144 + lines.length * LEADING,
  });
  for (const [index, { bold, plain }] of lines.entries()) {
    const y = 72 + (lines.length - index) * LEADING;
    if (bold !== undefined) {
      page.drawText(bold, { x: LEFT, y, size: 10, font: "Helvetica-Bold" });
    }
    if (plain !== undefined) {
      page.drawText(plain, {
        x: bold === undefined ? LEFT : LEFT + LABEL_WIDTH,
        y,
        size: 10,
      });
    }
  }
  return pdf.bytes();
};

const blocksOf = async (lines: readonly Line[]): Promise<readonly Block[]> => {
  const { documentAst } = await parseSkDecisionPdf({
    pdfBytes: pdfOf(lines),
    caseNumber: "1Test/1/2026",
    ecli: undefined,
    court: "Court",
    decisionDate: undefined,
    decisionType: undefined,
  });
  return documentAst.blocks;
};

const paragraphsOf = (blocks: readonly Block[]) =>
  blocks.flatMap((block) =>
    block.type === "paragraph"
      ? [{ number: block.number, text: block.plainText }]
      : [],
  );

const RULING: readonly Line[] = [
  { bold: "rozhodol:" },
  { plain: "Súd žalobu zamieta." },
];

/** A line as wide as the page allows, and the short one that ends a paragraph. */
const FULL_LINE =
  "súd posúdil námietku podľa predložených listín a vyjadrení oboch strán";
const LAST_LINE = "konania a považoval ju za nedôvodnú.";

const paragraphLines = (length: number): string[] => [
  `Napokon ${FULL_LINE}`,
  ...Array.from({ length: length - 1 }, () => FULL_LINE),
  LAST_LINE,
];

const REASONS_HEADINGS = [
  "Odôvodnenie",
  "Odôvodnenie:",
  "ODÔVODNENIE",
  "O d ô v o d n e n i e",
  "o d ô v o d n e n i e",
  "o d ô v o d n e n i e :",
] as const;

describe("numbered reasons", () => {
  // Each run lays out and reads a PDF, so every printed form has its own test
  // and its own time limit; the generated part is only the paragraph lengths.
  test.each(
    REASONS_HEADINGS.flatMap((heading) =>
      (["bold", "plain"] as const).map((numberType) => ({
        heading,
        numberType,
      })),
    ),
  )(
    "every number is the paragraph's own: $numberType numbers under $heading",
    async ({ heading, numberType }) => {
      await assertProperty(
        "every number is the paragraph's own: $numberType numbers under $heading",
        fc.asyncProperty(
          fc.array(fc.integer({ min: 1, max: 4 }), {
            minLength: 3,
            maxLength: 8,
          }),
          async (lengths) => {
            const paragraphs = lengths.map(paragraphLines);
            const blocks = await blocksOf([
              ...RULING,
              { bold: heading },
              ...paragraphs.flatMap(([first = "", ...rest], index) => {
                const label = `${String(index + 1)}.`;
                return [
                  numberType === "bold"
                    ? { bold: label, plain: first }
                    : { plain: `${label} ${first}` },
                  ...rest.map((plain) => ({ plain })),
                ];
              }),
            ]);
            expect(paragraphsOf(blocks).slice(-paragraphs.length)).toEqual(
              paragraphs.map((lines, index) => ({
                number: index + 1,
                text: lines.join(" "),
              })),
            );
          },
        ),
        { numRuns: 20 },
      );
    },
  );

  test("the numbers a quotation of another decision prints stay in its text", async () => {
    const own = [1, 2, 3].map((number) => ({
      bold: `${String(number)}.`,
      plain: "Žalobca podal žalobu.",
    }));
    const quoted = [85, 86, 87].map((number) => ({
      plain: `${String(number)}. Súdny dvor už rozhodol.`,
    }));
    const paragraphs = paragraphsOf(
      await blocksOf([
        ...RULING,
        { bold: "Odôvodnenie" },
        ...own,
        ...quoted,
        { bold: "4.", plain: "Žalovaný sa vyjadril." },
      ]),
    );
    expect(paragraphs.flatMap(({ number }) => number ?? [])).toEqual([
      1, 2, 3, 4,
    ]);
    for (const { plain } of quoted) {
      expect(paragraphs.map(({ text }) => text)).toContain(plain);
    }
  });
});

describe("the reasons' heading", () => {
  const opensReasons = async (line: Line): Promise<boolean> => {
    const blocks = await blocksOf([
      ...RULING,
      line,
      { bold: "1.", plain: "Žalobca podal žalobu." },
      { bold: "2.", plain: "Žalovaný sa vyjadril." },
      { bold: "3.", plain: "Súd vykonal dokazovanie." },
    ]);
    // Paragraphs of the ruling are never the court's numbered paragraphs.
    return paragraphsOf(blocks).some(({ number }) => number === 1);
  };

  test.each([...REASONS_HEADINGS])("%j in bold opens them", async (heading) => {
    expect(await opensReasons({ bold: heading })).toBe(true);
  });

  test.each<Line>([
    { bold: "Odôvodnenie rozsudku je zákonné." },
    { bold: "Odôvodnenie", plain: "rozsudku je zákonné." },
    { plain: "Odôvodnenie" },
    { bold: "odôvodnenie" },
    { plain: "Rozsudok neobsahuje riadne odôvodnenie" },
  ])("%j is text", async (line) => {
    expect(await opensReasons(line)).toBe(false);
    const text = [line.bold, line.plain].filter(Boolean).join(" ");
    const blocks = await blocksOf([...RULING, line]);
    expect(blocks.map((block) => block.plainText).join(" ")).toContain(text);
  });
});

describe("a bold opening that is no heading", () => {
  test.each(["7. mája", "14.000,- eur", "II/2024", "3 500"])(
    "%j neither numbers, cuts nor opens a paragraph",
    async (opening) => {
      const before = `Napokon ${FULL_LINE}`;
      const after = "podľa listiny predloženej stranami konania v spore sa";
      const paragraphs = paragraphsOf(
        await blocksOf([
          ...RULING,
          { bold: "Odôvodnenie" },
          { bold: "1.", plain: "Žalobca podal žalobu." },
          { bold: "2.", plain: before },
          { bold: opening, plain: after },
          { plain: LAST_LINE },
          { bold: "3.", plain: "Žalovaný sa vyjadril." },
        ]),
      );
      expect(paragraphs.slice(-3)).toEqual([
        { number: 1, text: "Žalobca podal žalobu." },
        { number: 2, text: `${before} ${opening} ${after} ${LAST_LINE}` },
        { number: 3, text: "Žalovaný sa vyjadril." },
      ]);
    },
  );

  test.each(["12.", "7. mája", "a)", "14.000,- eur"])(
    "%j reads the same in bold and in plain type",
    async (opening) => {
      const rest = "podľa predloženej listiny súd rozhodol.";
      const read = async (line: Line) =>
        paragraphsOf(
          await blocksOf([
            ...RULING,
            { bold: "Odôvodnenie" },
            { bold: "1.", plain: "Žalobca podal žalobu." },
            { bold: "2.", plain: "Žalovaný sa vyjadril." },
            line,
            { bold: "3.", plain: "Súd vykonal dokazovanie." },
          ]),
        );
      const bold = await read({ bold: opening, plain: rest });
      expect(bold).toEqual(await read({ plain: `${opening} ${rest}` }));
      expect(bold.flatMap(({ number }) => number ?? [])).toEqual([1, 2, 3]);
    },
  );
});

const RECORDED = [
  ...new Bun.Glob("sk-courts-*.pdf").scanSync(
    Bun.fileURLToPath(PARSER_FIXTURES_DIR),
  ),
].toSorted();

const compact = (text: string): string => text.replaceAll(/\s+/gu, "");

test("recorded decisions exist to compare", () => {
  expect(RECORDED.length).toBeGreaterThan(0);
});

test.each(RECORDED)(
  "%s: the blocks read as the printed lines do, numbers included",
  async (file) => {
    const pdfBytes = await Bun.file(new URL(file, PARSER_FIXTURES_DIR)).bytes();
    const lines = (await readPdfTextPages(pdfBytes)).flatMap((page) =>
      page.lines.map(({ text }) => text.replaceAll("\u00A0", " ").trim()),
    );
    const header = (label: string) =>
      lines
        .find((line) => line.startsWith(label))
        ?.slice(label.length)
        .trim();
    const omitted: string[] = [];
    const { documentAst } = await parseSkDecisionPdf({
      pdfBytes,
      caseNumber: header("Spisová značka:") ?? "",
      ecli: header("ECLI:"),
      court: header("Súd:") ?? "",
      decisionDate: undefined,
      decisionType: undefined,
      onOmittedLines: ({ metadataRows, pageHeaders }) => {
        omitted.push(...metadataRows);
        expect(pageHeaders).toEqual([]);
      },
    });

    let rest = compact(lines.join(""));
    const take = (printed: string) => {
      const next = compact(printed);
      expect(rest.slice(0, next.length)).toBe(next);
      rest = rest.slice(next.length);
    };
    // Without an ECLI row the header has no known end: only the court and
    // docket rows leave the text, and they are the file's first lines.
    take((omitted.length > 0 ? omitted : lines.slice(0, 2)).join(""));
    for (const block of documentAst.blocks) {
      if (block.type === "paragraph" && block.number !== undefined) {
        const marker = new RegExp(
          String.raw`^(?:\[${String(block.number)}\]|${String(block.number)}[.)])`,
          "u",
        ).exec(rest);
        take(marker?.[0] ?? `number ${String(block.number)}`);
      }
      // The parser marks where a name was blacked out; the page prints none.
      take(block.plainText.replaceAll("anonymizované", ""));
    }
    expect(rest).toBe("");
  },
);
