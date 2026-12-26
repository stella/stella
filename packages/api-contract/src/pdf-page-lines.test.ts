import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  PDF_PAGE_LINE_ORDER,
  pdfPageLinesText,
  pdfPageLineText,
  readPdfPageLines,
} from "./pdf-page-lines";
import type { ExtractedPdfChar, ExtractedPdfPageText } from "./pdf-page-lines";
import {
  extractedText,
  LETTER_EM,
  libpdfPage,
  MARGIN,
  rightToLeft,
  SIZE,
  widthOf,
} from "./pdf-page-lines.fixtures";
import type { Fragment } from "./pdf-page-lines.fixtures";

const readText = (page: ExtractedPdfPageText) =>
  pdfPageLinesText(readPdfPageLines(page).lines);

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
  "regulation",
  "member",
  "state",
  "authority",
  "contract",
  "provision",
  "annex",
  "and",
  "measures",
  "referred",
  "to",
  "in",
  "paragraph",
] as const;

const wordsArb = (minChars: number, maxChars: number) =>
  fc
    .array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 40 })
    .map((words) => {
      let text = "";
      for (const word of words) {
        const next = text === "" ? word : `${text} ${word}`;
        if (next.length > maxChars) {
          break;
        }
        text = next;
      }
      return text.length >= minChars ? text : text.padEnd(minChars, ".");
    });

// ---------------------------------------------------------------------------
// Two columns, with a header, a title across them, footnotes and a page
// number; each part optional.

type ColumnPage = {
  fragments: Fragment[];
  /** The text in reading order. */
  expected: string;
};

const columnLines = ({
  texts,
  x,
  top,
  pitch,
}: {
  texts: readonly string[];
  x: number;
  top: number;
  pitch: number;
}): Fragment[] =>
  texts.map((text, index) => ({ text, x, baseline: top - index * pitch }));

/** Paragraphs of full lines, each ending on a shorter line. */
const columnTextsArb = (columnChars: number) =>
  fc
    .array(
      fc.tuple(
        fc.array(wordsArb(Math.ceil(columnChars * 0.88), columnChars), {
          minLength: 3,
          maxLength: 6,
        }),
        wordsArb(4, Math.floor(columnChars * 0.6)),
      ),
      { minLength: 1, maxLength: 4 },
    )
    .map((paragraphs) =>
      paragraphs.flatMap(([lines, last]) => [...lines, last]),
    );

const columnPageArb: fc.Arbitrary<ColumnPage> = fc
  .record({
    columnChars: fc.integer({ min: 30, max: 48 }),
    gutterEm: fc.double({ min: 1.2, max: 3, noNaN: true }),
    leftPitchEm: fc.double({ min: 1.1, max: 1.5, noNaN: true }),
    // Columns set on one grid, or each with its own line spacing.
    rightPitchDeltaEm: fc.oneof(
      fc.constant(0),
      fc.double({ min: -0.3, max: 0.3, noNaN: true }),
    ),
    rightOffsetEm: fc.oneof(
      fc.constant(0),
      fc.double({ min: -0.6, max: 0.6, noNaN: true }),
    ),
    seeds: fc.record({
      header: fc.boolean(),
      title: fc.boolean(),
      footnotes: fc.integer({ min: 0, max: 3 }),
      pageNumber: fc.boolean(),
    }),
  })
  .chain((layout) =>
    fc.record({
      layout: fc.constant(layout),
      left: columnTextsArb(layout.columnChars),
      right: columnTextsArb(layout.columnChars),
      footnotes: fc.array(
        wordsArb(layout.columnChars * 2 + 6, layout.columnChars * 2 + 8),
        {
          minLength: layout.seeds.footnotes,
          maxLength: layout.seeds.footnotes,
        },
      ),
    }),
  )
  .map(({ layout, left, right, footnotes }): ColumnPage => {
    const columnWidth = layout.columnChars * LETTER_EM * SIZE;
    const gutter = layout.gutterEm * SIZE;
    const rightX = MARGIN + columnWidth + gutter;
    const pageRight = rightX + columnWidth;
    const middle = (MARGIN + pageRight) / 2;
    const top = 700;
    const leftPitch = layout.leftPitchEm * SIZE;
    const rightPitch = (layout.leftPitchEm + layout.rightPitchDeltaEm) * SIZE;
    const leftFragments = columnLines({
      texts: left,
      x: MARGIN,
      top,
      pitch: leftPitch,
    });
    const rightFragments = columnLines({
      texts: right,
      x: rightX,
      top: top + layout.rightOffsetEm * SIZE,
      pitch: rightPitch,
    });
    const bottom = Math.min(
      ...[...leftFragments, ...rightFragments].map(({ baseline }) => baseline),
    );
    const fragments: Fragment[] = [...leftFragments, ...rightFragments];
    const expected: string[] = [];
    if (layout.seeds.header) {
      const journal = "Official Journal of the Union";
      const header = [
        { text: "L 123/45", x: MARGIN, baseline: top + 5 * SIZE },
        {
          text: journal,
          x: middle - widthOf(journal) / 2,
          baseline: top + 5 * SIZE,
        },
        {
          text: "4.5.2023",
          x: pageRight - widthOf("4.5.2023"),
          baseline: top + 5 * SIZE,
        },
      ];
      fragments.push(...header);
      expected.push(header.map(({ text }) => text).join(" "));
    }
    if (layout.seeds.title) {
      const title = "REGULATION ON CROSS BORDER SERVICE OF DOCUMENTS";
      fragments.push({
        text: title,
        x: middle - widthOf(title) / 2,
        baseline: top + 2.5 * SIZE,
      });
      expected.push(title);
    }
    expected.push(...left, ...right);
    for (const [index, text] of footnotes.entries()) {
      fragments.push({
        text,
        x: MARGIN,
        baseline: bottom - (2.5 + index * 1.2) * SIZE,
      });
      expected.push(text);
    }
    if (layout.seeds.pageNumber) {
      fragments.push({
        text: "7",
        x: middle - widthOf("7") / 2,
        baseline: bottom - (6 + footnotes.length * 1.2) * SIZE,
      });
      expected.push("7");
    }
    return { fragments, expected: expected.join("\n") };
  });

// ---------------------------------------------------------------------------
// One column: prose, headings, numbered paragraphs, tables of short cells, a
// contents list, a place and date line, text set right to left.

const singleColumnRowArb = fc.oneof(
  wordsArb(30, 90).map((text) => [{ text, x: MARGIN }]),
  wordsArb(10, 80).map((text) => [{ text, x: MARGIN + 1.5 * SIZE }]),
  wordsArb(8, 30).map((text) => [{ text, x: 300 - widthOf(text) / 2 }]),
  fc
    .tuple(fc.integer({ min: 1, max: 40 }), wordsArb(10, 80))
    .map(([number, text]) => [
      { text: `${String(number)}.`, x: MARGIN },
      { text, x: MARGIN + 3 * SIZE },
    ]),
  fc
    .array(wordsArb(2, 9), { minLength: 2, maxLength: 5 })
    .map((cells) =>
      cells.map((text, column) => ({ text, x: MARGIN + column * 7 * SIZE })),
    ),
  fc
    .tuple(wordsArb(8, 40), fc.integer({ min: 1, max: 300 }))
    .map(([text, page]) => [
      { text, x: MARGIN },
      { text: String(page), x: 500 - widthOf(String(page)) },
    ]),
  fc.constant([
    { text: "Prague", x: MARGIN },
    { text: "4 May 2023", x: 500 - widthOf("4 May 2023") },
  ]),
  fc
    .constantFrom("שלום עולם ומלואו", "בית המשפט העליון")
    .map((text) => [rightToLeft({ text, x: 500, baseline: 0 })]),
);

// A block of short lines above a block of indented or right-aligned ones:
// both wide enough for a column and separated by an empty band, but stacked,
// not side by side.
const STACKED_INDENT_X = 280;
const STACKED_RIGHT_EDGE = 500;
const stackedBlocksArb = fc
  .tuple(
    fc.array(wordsArb(24, 40), { minLength: 3, maxLength: 8 }),
    fc.array(wordsArb(24, 44), { minLength: 3, maxLength: 8 }),
    fc.constantFrom("indented", "right-aligned"),
  )
  .map(([upper, lower, placement]) => [
    ...upper.map((text) => [{ text, x: MARGIN }]),
    ...lower.map((text) => [
      {
        text,
        x:
          placement === "indented"
            ? STACKED_INDENT_X
            : STACKED_RIGHT_EDGE - widthOf(text),
      },
    ]),
  ]);

// ---------------------------------------------------------------------------
// Text set at an angle over a page: a diagonal watermark, a note up or down
// the margin. Sizes other than the page's own tell its glyphs apart.

const watermarkArb = fc
  .record({
    text: fc.constantFrom("DRAFT", "COPY", "CONFIDENTIAL"),
    angle: fc.integer({ min: 30, max: 60 }),
    size: fc.integer({ min: 40, max: 80 }),
    x: fc.integer({ min: 80, max: 250 }),
    baseline: fc.integer({ min: 300, max: 650 }),
  })
  .map((fragment): Fragment => fragment);

const marginNoteArb = fc
  .record({
    text: fc.constantFrom("Page 3 of 12", "1 2 3 4 5 6 7 8 9 10"),
    angle: fc.constantFrom(90, 270),
    size: fc.integer({ min: 7, max: 9 }),
    x: fc.integer({ min: 20, max: 30 }),
    baseline: fc.integer({ min: 300, max: 650 }),
  })
  .map((fragment): Fragment => fragment);

const decorationsArb = fc
  .tuple(fc.option(watermarkArb), fc.option(marginNoteArb))
  .map((decorations) => decorations.filter((fragment) => fragment !== null));

const isDecoration = (glyph: ExtractedPdfChar) => glyph.fontSize !== SIZE;

/** Text with whitespace runs as one space and blank lines left out. */
const squeezed = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line !== "")
    .join("\n");

/** What the page's own text reads: its lines without the decorations'
 *  glyphs, `squeezed`. */
const ownText = (lines: readonly (readonly ExtractedPdfChar[])[]) =>
  squeezed(
    lines
      .map((line) =>
        line
          .filter((glyph) => !isDecoration(glyph))
          .map(({ char }) => char)
          .join(""),
      )
      .join("\n"),
  );

const singleColumnPageArb = fc
  .array(
    fc.oneof(
      {
        weight: 4,
        arbitrary: fc.tuple(
          singleColumnRowArb.map((row) => [row]),
          fc.double({ min: 1.1, max: 3, noNaN: true }),
        ),
      },
      {
        // Close enough for one run of lines: no vertical gap ends it.
        weight: 1,
        arbitrary: fc.tuple(
          stackedBlocksArb,
          fc.double({ min: 1.1, max: 2.4, noNaN: true }),
        ),
      },
    ),
    { minLength: 1, maxLength: 30 },
  )
  .map((blocks) => {
    let baseline = 760;
    return blocks.flatMap(([rows, pitchEm]) =>
      rows.flatMap((fragments) => {
        baseline -= pitchEm * SIZE;
        return fragments.map((fragment): Fragment => ({
          ...fragment,
          baseline,
        }));
      }),
    );
  });

// ---------------------------------------------------------------------------
// Two columns of busy level text: short lines, list labels, orphan words,
// centred lines and superscripts raised in the same size, drawn column by
// column or row by row. Nothing in them is set at an angle.

const BUSY_COLUMN_WIDTH = 230;
const BUSY_RIGHT_X = MARGIN + BUSY_COLUMN_WIDTH + 20;

const busyLineArb = fc.oneof(
  wordsArb(30, 44).map((text) => [{ text, dx: 0, rise: 0 }]),
  wordsArb(2, 12).map((text) => [{ text, dx: 0, rise: 0 }]),
  fc
    .constantFrom("so.", "it.", "a.", "do.")
    .map((text) => [{ text, dx: 0, rise: 0 }]),
  fc
    .tuple(fc.constantFrom("1.", "a)", "I.", "(iv)", "12."), wordsArb(10, 36))
    .map(([label, text]) => [
      { text: label, dx: 0, rise: 0 },
      { text, dx: 3 * SIZE, rise: 0 },
    ]),
  wordsArb(4, 24).map((text) => [
    { text, dx: (BUSY_COLUMN_WIDTH - widthOf(text)) / 2, rise: 0 },
  ]),
  fc
    .tuple(
      wordsArb(10, 36),
      fc.constantFrom("1", "2", "12", "*"),
      fc.double({ min: 0.15, max: 0.5, noNaN: true }),
    )
    .map(([text, mark, rise]) => [
      { text, dx: 0, rise: 0 },
      { text: mark, dx: widthOf(text), rise: rise * SIZE },
    ]),
);

const busyColumnPageArb = fc
  .record({
    left: fc.array(busyLineArb, { minLength: 3, maxLength: 14 }),
    right: fc.array(busyLineArb, { minLength: 3, maxLength: 14 }),
    leftPitch: fc.double({ min: 1.1, max: 1.4, noNaN: true }),
    rightPitch: fc.double({ min: 1.1, max: 1.4, noNaN: true }),
    byRow: fc.boolean(),
  })
  .map(({ left, right, leftPitch, rightPitch, byRow }) => {
    const place = (
      lines: typeof left,
      x: number,
      pitch: number,
    ): Fragment[][] =>
      lines.map((pieces, row) =>
        pieces.map(({ text, dx, rise }) => ({
          text,
          x: x + dx,
          baseline: 700 - row * pitch * SIZE + rise,
        })),
      );
    const leftLines = place(left, MARGIN, leftPitch);
    const rightLines = place(right, BUSY_RIGHT_X, rightPitch);
    if (!byRow) {
      return [...leftLines, ...rightLines].flat();
    }
    return Array.from(
      { length: Math.max(leftLines.length, rightLines.length) },
      (_, row) => [...(leftLines.at(row) ?? []), ...(rightLines.at(row) ?? [])],
    ).flat();
  });

/** The page as LibPDF would give it without drawing order: no glyph can
 *  then be told apart as set at an angle by how it steps from the last. */
const withoutDrawingOrder = (
  page: ExtractedPdfPageText,
): ExtractedPdfPageText => ({
  lines: page.lines.map(({ spans }) => ({
    spans: spans.map(({ chars }) => ({
      chars: chars.map(({ char, bbox, baseline, fontSize }) => ({
        char,
        bbox,
        baseline,
        fontSize,
      })),
    })),
  })),
});

/** A page in one column, under a watermark or beside a margin note or not. */
const singleColumnDecoratedArb = fc
  .tuple(singleColumnPageArb, decorationsArb)
  .map(([fragments, decorations]) => [...fragments, ...decorations]);

describe("PDF page lines in reading order", () => {
  test("a page in one column reads exactly as LibPDF reads it", async () => {
    await assertProperty(
      "a page in one column reads exactly as LibPDF reads it",
      fc.property(singleColumnDecoratedArb, (fragments) => {
        const page = libpdfPage(fragments);
        const read = readPdfPageLines(page);
        expect(read.order).toBe(PDF_PAGE_LINE_ORDER.extracted);
        expect(pdfPageLinesText(read.lines)).toBe(extractedText(page));
        // The same glyphs, not copies.
        const input = page.lines.flatMap(({ spans }) =>
          spans.flatMap(({ chars }) => chars),
        );
        const glyphs = read.lines.flat();
        expect(glyphs.length).toBe(input.length);
        expect(glyphs.every((glyph, at) => glyph === input[at])).toBe(true);
      }),
    );
  });

  test("two columns read one after the other, between what spans them", async () => {
    await assertProperty(
      "two columns read one after the other, between what spans them",
      fc.property(columnPageArb, ({ fragments, expected }) => {
        expect(readText(libpdfPage(fragments))).toBe(expected);
      }),
    );
  });

  test("text set at an angle follows the columns, which read as without it", async () => {
    await assertProperty(
      "text set at an angle follows the columns, which read as without it",
      fc.property(
        columnPageArb,
        decorationsArb.filter((decorations) => decorations.length > 0),
        ({ fragments, expected }, decorations) => {
          const read = readPdfPageLines(
            libpdfPage([...fragments, ...decorations]),
          );
          expect(read.order).toBe(PDF_PAGE_LINE_ORDER.columns);
          expect(ownText(read.lines)).toBe(squeezed(expected));
          const glyphs = read.lines.flat();
          const lastOwnInk = glyphs.findLastIndex(
            (glyph) => !isDecoration(glyph) && glyph.char.trim() !== "",
          );
          const firstDecoration = glyphs.findIndex(isDecoration);
          expect(firstDecoration).toBeGreaterThan(lastOwnInk);
        },
      ),
    );
  });

  test("busy level text in columns has no glyph set aside as turned", async () => {
    await assertProperty(
      "busy level text in columns has no glyph set aside as turned",
      fc.property(busyColumnPageArb, (fragments) => {
        const page = libpdfPage(fragments);
        expect(readText(page)).toBe(readText(withoutDrawingOrder(page)));
      }),
    );
  });

  test("every glyph is read exactly once; only gutter spaces are dropped", async () => {
    await assertProperty(
      "every glyph is read exactly once; only gutter spaces are dropped",
      fc.property(
        fc.oneof(
          fc
            .tuple(columnPageArb, decorationsArb)
            .map(([{ fragments }, decorations]) => [
              ...fragments,
              ...decorations,
            ]),
          singleColumnDecoratedArb,
        ),
        (fragments) => {
          const page = libpdfPage(fragments);
          const input = page.lines.flatMap(({ spans }) =>
            spans.flatMap(({ chars }) => chars),
          );
          const read = readPdfPageLines(page).lines.flat();
          expect(new Set(read).size).toBe(read.length);
          const inputSet = new Set(input);
          expect(read.every((glyph) => inputSet.has(glyph))).toBe(true);
          const readSet = new Set(read);
          expect(
            input.filter(
              (glyph) => !readSet.has(glyph) && glyph.char.trim() !== "",
            ),
          ).toEqual([]);
        },
      ),
    );
  });

  const twoColumns = {
    left: [
      "The authority shall notify the parties",
      "within thirty days of receipt of the",
      "request and state the measures taken",
      "under the provision in this annex.",
    ],
    right: [
      "A member state may refer the matter",
      "to the court where the authority does",
      "not act within the period referred to",
      "in the first paragraph of the annex.",
    ],
  };
  const RIGHT_X = 290;
  const FIRST_ROW_JOINED =
    "The authority shall notify the parties A member state may refer the matter";

  test("columns set on one grid no longer interleave", () => {
    const page = libpdfPage([
      ...columnLines({
        texts: twoColumns.left,
        x: MARGIN,
        top: 700,
        pitch: 12,
      }),
      ...columnLines({
        texts: twoColumns.right,
        x: RIGHT_X,
        top: 700,
        pitch: 12,
      }),
    ]);
    // LibPDF joins the columns line by line.
    expect(extractedText(page).split("\n").at(0)).toBe(FIRST_ROW_JOINED);
    expect(readText(page)).toBe(
      [...twoColumns.left, ...twoColumns.right].join("\n"),
    );
  });

  test("columns whose baselines drift apart read one after the other", () => {
    // The right column's lines are spaced wider: some sit within LibPDF's
    // tolerance of a left line and join it, others fall between two.
    const page = libpdfPage([
      ...columnLines({
        texts: twoColumns.left,
        x: MARGIN,
        top: 700,
        pitch: 12,
      }),
      ...columnLines({
        texts: twoColumns.right,
        x: RIGHT_X,
        top: 699,
        pitch: 15.5,
      }),
    ]);
    const extracted = extractedText(page).split("\n");
    expect(extracted).toContain(FIRST_ROW_JOINED);
    expect(extracted).toContain("to the court where the authority does");
    expect(extracted.length).toBeGreaterThan(4);
    expect(readText(page)).toBe(
      [...twoColumns.left, ...twoColumns.right].join("\n"),
    );
  });

  test("a header, a title across the columns and a page number keep their place", () => {
    const title = "REGULATION ON CROSS BORDER SERVICE";
    const middle = (MARGIN + RIGHT_X + 190) / 2;
    const page = libpdfPage([
      { text: "L 123/45", x: MARGIN, baseline: 760 },
      { text: "Official Journal of the Union", x: middle - 72, baseline: 760 },
      { text: "4.5.2023", x: 440, baseline: 760 },
      { text: title, x: middle - widthOf(title) / 2, baseline: 730 },
      ...columnLines({
        texts: twoColumns.left,
        x: MARGIN,
        top: 700,
        pitch: 12,
      }),
      ...columnLines({
        texts: twoColumns.right,
        x: RIGHT_X,
        top: 700,
        pitch: 12,
      }),
      { text: "7", x: middle, baseline: 600 },
    ]);
    expect(readText(page)).toBe(
      [
        "L 123/45 Official Journal of the Union 4.5.2023",
        title,
        ...twoColumns.left,
        ...twoColumns.right,
        "7",
      ].join("\n"),
    );
  });

  test("a table keeps each row on one line", () => {
    const rows = [
      ["Article", "Authority", "Period", "Fee"],
      ["3", "court", "30 days", "120"],
      ["4", "registry", "15 days", "80"],
      ["5", "notary", "10 days", "60"],
      ["6", "court", "60 days", "200"],
    ];
    const tables = [
      // Short cells.
      rows.map((cells, row) =>
        cells.map((text, column) => ({
          text,
          x: MARGIN + column * 90,
          baseline: 700 - row * 14,
        })),
      ),
      // A long text column beside figures: both sides of a gutter are wide
      // enough to be columns, but a row's cells share one baseline and do
      // not fill their width.
      rows.map((cells, row) => [
        {
          text: `${cells[1] ?? ""} of the member state concerned`,
          x: MARGIN,
          baseline: 700 - row * 14,
        },
        { text: cells[2] ?? "", x: 300, baseline: 700 - row * 14 },
        { text: cells[3] ?? "", x: 420, baseline: 700 - row * 14 },
      ]),
    ];
    for (const table of tables) {
      const page = libpdfPage(table.flat());
      const read = readPdfPageLines(page);
      expect(read.order).toBe(PDF_PAGE_LINE_ORDER.extracted);
      expect(read.lines.map(pdfPageLineText)).toEqual(
        extractedText(page).split("\n"),
      );
    }
  });

  test("a contents page keeps each entry on one line with its page number", () => {
    const entries = [
      ["Article 1 Subject matter", "3"],
      ["Article 2 Definitions", "4"],
      ["Article 3 Service of documents", "7"],
      ["Article 4 Transmission", "9"],
      ["Article 5 Translation of documents", "12"],
    ];
    const leaders = [
      // Dots set close together: one stretch up to the page number.
      (text: string) => text.padEnd(70, "."),
      // Dots set apart, each its own stretch.
      (text: string) =>
        `${text} ${".  ".repeat(20 - Math.ceil(text.length / 3))}`,
    ];
    for (const leader of leaders) {
      const page = libpdfPage(
        entries.flatMap(([title = "", number = ""], row) => [
          { text: leader(title), x: MARGIN, baseline: 700 - row * 16 },
          { text: number, x: 500 - widthOf(number), baseline: 700 - row * 16 },
        ]),
      );
      const read = readPdfPageLines(page);
      expect(read.order).toBe(PDF_PAGE_LINE_ORDER.extracted);
      expect(pdfPageLinesText(read.lines)).toBe(extractedText(page));
    }
  });

  describe("malformed geometry keeps LibPDF's lines", () => {
    const columnsPage = () =>
      libpdfPage([
        ...columnLines({
          texts: twoColumns.left,
          x: MARGIN,
          top: 700,
          pitch: 12,
        }),
        ...columnLines({
          texts: twoColumns.right,
          x: RIGHT_X,
          top: 700,
          pitch: 12,
        }),
      ]);
    const withGlyph = (
      page: ExtractedPdfPageText,
      change: (glyph: ExtractedPdfChar) => ExtractedPdfChar,
    ): ExtractedPdfPageText => ({
      lines: page.lines.map((line, lineAt) => ({
        spans: line.spans.map((span, spanAt) => ({
          chars: span.chars.map((glyph, glyphAt) =>
            lineAt === 1 && spanAt === 0 && glyphAt === 2
              ? change(glyph)
              : glyph,
          ),
        })),
      })),
    });
    const expectExtracted = (page: ExtractedPdfPageText) => {
      const read = readPdfPageLines(page);
      expect(read.order).toBe(PDF_PAGE_LINE_ORDER.extracted);
      expect(pdfPageLinesText(read.lines)).toBe(extractedText(page));
    };

    test("the unchanged page is read in columns", () => {
      expect(readPdfPageLines(columnsPage()).order).toBe(
        PDF_PAGE_LINE_ORDER.columns,
      );
    });

    test("a mirrored glyph: negative width", () => {
      expectExtracted(
        withGlyph(columnsPage(), (glyph) => ({
          ...glyph,
          bbox: { ...glyph.bbox, width: -glyph.bbox.width },
        })),
      );
    });

    test("a glyph turned upside down: negative height", () => {
      expectExtracted(
        withGlyph(columnsPage(), (glyph) => ({
          ...glyph,
          bbox: { ...glyph.bbox, height: -glyph.bbox.height },
        })),
      );
    });

    test("a page of text turned 180° alone: no line to find columns in", () => {
      const page = columnsPage();
      expectExtracted({
        lines: page.lines.map(({ spans }) => ({
          spans: spans.map(({ chars }) => ({
            chars: chars.map((glyph) => ({
              ...glyph,
              bbox: { ...glyph.bbox, y: glyph.baseline - glyph.bbox.height },
            })),
          })),
        })),
      });
    });

    for (const fontSize of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
    ]) {
      test(`a font size of ${String(fontSize)}`, () => {
        expectExtracted(
          withGlyph(columnsPage(), (glyph) => ({ ...glyph, fontSize })),
        );
      });
    }

    test("a non-finite coordinate", () => {
      expectExtracted(
        withGlyph(columnsPage(), (glyph) => ({
          ...glyph,
          bbox: { ...glyph.bbox, x: Number.NaN },
        })),
      );
    });

    test("an empty page", () => {
      expect(readPdfPageLines({ lines: [] })).toEqual({
        order: PDF_PAGE_LINE_ORDER.extracted,
        lines: [],
      });
    });

    test("a page of one glyph", () => {
      expectExtracted(libpdfPage([{ text: "7", x: 300, baseline: 40 }]));
    });
  });

  describe("text set at an angle", () => {
    const watermark: Fragment = {
      text: "DRAFT",
      x: 150,
      baseline: 600,
      angle: 45,
      size: 60,
    };
    const marginNote: Fragment = {
      text: "Page 3 of 12",
      x: 30,
      baseline: 640,
      angle: 90,
      size: 8,
    };
    const columnsUnder = (decorations: readonly Fragment[]) =>
      libpdfPage([
        ...columnLines({
          texts: twoColumns.left,
          x: MARGIN,
          top: 700,
          pitch: 12,
        }),
        ...columnLines({
          texts: twoColumns.right,
          x: RIGHT_X,
          top: 700,
          pitch: 12,
        }),
        ...decorations,
      ]);

    test.each([
      ["a diagonal watermark", [watermark]],
      ["a note up the margin", [marginNote]],
      ["both", [watermark, marginNote]],
    ])(
      "columns under %s read in columns, the turned text after",
      (_label, decorations) => {
        const page = columnsUnder(decorations);
        if (decorations.includes(watermark)) {
          // The watermark's letters join the columns' lines in LibPDF's text.
          expect(
            page.lines.some(({ spans }) => {
              const chars = spans.flatMap((span) => span.chars);
              return (
                chars.some(isDecoration) &&
                chars.some((glyph) => !isDecoration(glyph))
              );
            }),
          ).toBe(true);
        }
        const read = readPdfPageLines(page);
        expect(read.order).toBe(PDF_PAGE_LINE_ORDER.columns);
        expect(ownText(read.lines)).toBe(
          [...twoColumns.left, ...twoColumns.right].join("\n"),
        );
        const glyphs = read.lines.flat();
        expect(glyphs.findIndex(isDecoration)).toBeGreaterThan(
          glyphs.findLastIndex(
            (glyph) => !isDecoration(glyph) && glyph.char.trim() !== "",
          ),
        );
      },
    );

    test("a watermark across the gutter on every other line does not hide it", () => {
      // "A" joins the second line and "R" stands alone between the third
      // and fourth, both across the gutter: no three lines in a row leave it
      // empty.
      const across: Fragment = {
        text: "DRAFT",
        x: 237.6,
        baseline: 645.6,
        angle: 45,
        size: 60,
      };
      const page = columnsUnder([across]);
      const read = readPdfPageLines(page);
      expect(read.order).toBe(PDF_PAGE_LINE_ORDER.columns);
      expect(ownText(read.lines)).toBe(
        [...twoColumns.left, ...twoColumns.right].join("\n"),
      );
    });

    test("list numbers drawn down a column before their lines stay level", () => {
      // Each number steps straight down from the last, as a string set at
      // 90° would; each lands on a line that holds its item's words too.
      const numbers = twoColumns.left.map((_, row) => ({
        text: String(row + 1),
        x: MARGIN,
        baseline: 700 - row * 12,
      }));
      const page = libpdfPage([
        ...numbers,
        ...columnLines({
          texts: twoColumns.left,
          x: MARGIN + widthOf("1 "),
          top: 700,
          pitch: 12,
        }),
        ...columnLines({
          texts: twoColumns.right,
          x: RIGHT_X,
          top: 700,
          pitch: 12,
        }),
      ]);
      const read = readPdfPageLines(page);
      expect(read.order).toBe(PDF_PAGE_LINE_ORDER.columns);
      expect(read.lines.map(pdfPageLineText)).toEqual(
        readPdfPageLines(withoutDrawingOrder(page)).lines.map(pdfPageLineText),
      );
      // The number keeps its place at the start of its item's line.
      expect(
        read.lines.slice(0, twoColumns.left.length).map(pdfPageLineText),
      ).toEqual(twoColumns.left.map((text, row) => `${row + 1}${text}`));
    });

    test("a watermark letter merged into a column's line still counts it", () => {
      // The watermark's "A" joins the second left line's segment and reaches
      // into the gutter; the right column's line beside it starts indented,
      // past the letter's reach. The left column holds three lines: without
      // that one, too few for columns.
      const left = twoColumns.left.slice(0, 3);
      const page = libpdfPage([
        ...columnLines({ texts: left, x: MARGIN, top: 700, pitch: 12 }),
        ...twoColumns.right.map((text, row) => ({
          text,
          x: row === 1 ? RIGHT_X + 35 : RIGHT_X,
          baseline: 700 - row * 12,
        })),
        { text: "AUDIT", x: 265, baseline: 688, angle: 45, size: 60 },
      ]);
      const merged = page.lines
        .map(({ spans }) => spans.flatMap(({ chars }) => chars))
        .find(
          (chars) =>
            chars.some(isDecoration) &&
            chars.some((glyph) => !isDecoration(glyph)),
        );
      expect(merged?.map(({ char }) => char).join("")).toBe(
        `${twoColumns.left[1] ?? ""} A ${twoColumns.right[1] ?? ""}`,
      );
      const read = readPdfPageLines(page);
      expect(read.order).toBe(PDF_PAGE_LINE_ORDER.columns);
      expect(ownText(read.lines)).toBe(
        [...left, ...twoColumns.right].join("\n"),
      );
    });

    test("a page in one column under a watermark reads exactly as LibPDF reads it", () => {
      const page = libpdfPage([
        ...columnLines({
          texts: [
            "The authority shall notify the parties within thirty days of receipt",
            "of the request and state the measures taken under the provision in",
            "this annex; a member state may refer the matter to the court where",
            "the authority does not act within the period referred to above.",
          ],
          x: MARGIN,
          top: 700,
          pitch: 12,
        }),
        watermark,
        marginNote,
      ]);
      const read = readPdfPageLines(page);
      expect(read.order).toBe(PDF_PAGE_LINE_ORDER.extracted);
      expect(pdfPageLinesText(read.lines)).toBe(extractedText(page));
    });
  });

  test("a line set right to left keeps LibPDF's order", () => {
    const page = libpdfPage([
      { text: "The court ruled as follows", x: MARGIN, baseline: 700 },
      rightToLeft({ text: "בית המשפט העליון", x: 500, baseline: 686 }),
    ]);
    expect(readText(page)).toBe(extractedText(page));
    expect(readText(page).split("\n").at(1)).toBe("בית המשפט העליון");
  });

  test("columns set right to left read from the right column", () => {
    const right = [
      "בית המשפט העליון דן בערעור על פסק הדין",
      "של בית המשפט המחוזי בעניין החוזה בין",
      "הצדדים ובשאלת המועד למסירת ההודעה",
    ];
    const left = [
      "ההחלטה ניתנה לאחר שמיעת טענות הצדדים",
      "ועיון בכל המסמכים שהוגשו לבית המשפט",
      "ובית המשפט קבע כי הערעור מתקבל",
    ];
    const page = libpdfPage([
      ...right.map((text, row) =>
        rightToLeft({ text, x: 540, baseline: 700 - row * 12 }),
      ),
      ...left.map((text, row) =>
        rightToLeft({ text, x: 280, baseline: 700 - row * 12 }),
      ),
    ]);
    expect(readText(page)).toBe([...right, ...left].join("\n"));
  });
});
