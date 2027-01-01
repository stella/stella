import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { readerAnchorPiecesOf } from "./case-law-reader";
import { type Block, plainTextOf, tableCellPieceId } from "./document-ast";
import type { Inline } from "./inline";
import {
  createPassageReader,
  inlineReading,
  readingSpanOf,
  renderedSpanOf,
} from "./passage-reading";
import { placeReaderMarks, readerTextQuoteContext } from "./reader-text-quote";

const text = (value: string): Inline => ({ type: "text", text: value });
const raised = (value: string): Inline => ({
  type: "superscript",
  children: [text(value)],
});
const noteMark = (value: string): Inline => ({
  type: "superscript",
  role: "note-mark",
  children: [text(value)],
});
const paragraph = (anchorId: string, inlines: Inline[]): Block => ({
  type: "paragraph",
  id: anchorId,
  anchorId,
  inlines,
  plainText: plainTextOf(inlines),
});

/** The passage `quote` marks in `block`, as a saved mark holds it. */
const markOn = (blockAnchorId: string, rendered: string, quote: string) => {
  const startOffset = rendered.indexOf(quote);
  expect(startOffset).toBeGreaterThanOrEqual(0);
  return {
    blockAnchorId,
    endOffset: startOffset + quote.length,
    quote,
    startOffset,
  };
};

describe("a marked passage as the text reads", () => {
  const rate = [
    text("Under 10"),
    raised("25"),
    text(" Bq per s"),
    raised("-1"),
  ];
  const rendered = "Under 1025 Bq per s-1";

  test.each([
    ["1025 Bq", "10^25 Bq"],
    ["1025", "10^25"],
    ["10", "10"],
    // Raised digits alone have no base to be a power of.
    ["25 Bq", "25 Bq"],
    ["per s-1", "per s^-1"],
    ["Under", "Under"],
  ])("statute words %j read %j", (quote, reading) => {
    const read = createPassageReader([paragraph("p", rate)], "law");
    expect(read(markOn("p", rendered, quote))).toBe(reading);
  });

  test("a decision keeps its own projection", () => {
    const read = createPassageReader([paragraph("p", rate)], "search");
    expect(read(markOn("p", rendered, "1025 Bq per s-1"))).toBe(
      "10^25 Bq per s-1",
    );
  });

  test("a note beside a number is set apart, and only when it is marked", () => {
    const read = createPassageReader(
      [paragraph("p", [text("in 2026"), noteMark("3"), text(" the rate")])],
      "law",
    );
    const words = "in 20263 the rate";
    expect(read(markOn("p", words, "in 20263"))).toBe("in 2026 3");
    expect(read(markOn("p", words, "in 2026"))).toBe("in 2026");
    expect(read(markOn("p", words, "3 the"))).toBe("3 the");
  });

  test("a table cell is read under its own anchor", () => {
    const inlines = [text("10"), raised("25")];
    const table: Block = {
      type: "table",
      id: "t",
      anchorId: "t",
      plainText: "Limit 10^25",
      rows: [
        [
          { inlines: [text("Limit")], plainText: "Limit" },
          { inlines, plainText: "10^25" },
        ],
      ],
    };
    const anchorId = tableCellPieceId({
      blockId: "t",
      columnIndex: 1,
      rowIndex: 0,
    });
    const read = createPassageReader([table], "law");
    expect(read(markOn(anchorId, "1025", "1025"))).toBe("10^25");
  });

  test("a saved mark keeps its place in a statute with raised powers", () => {
    const statute = paragraph("par_1", [
      text("Under 10"),
      raised("-"),
      raised("3"),
      text(" per m"),
      raised("-"),
      raised("1(3e)"),
      text(" and the words behind it."),
    ]);
    const shown = "Under 10-3 per m-1(3e) and the words behind it.";
    expect(statute.plainText).toBe(shown);
    const saved = ["m-1(3e)", "the words behind it"].map((quote) => {
      const mark = markOn("par_1", shown, quote);
      return { ...mark, ...readerTextQuoteContext(shown, mark), id: quote };
    });

    const { placed, orphaned } = placeReaderMarks(
      saved,
      readerAnchorPiecesOf(statute),
    );
    expect(orphaned).toEqual([]);
    expect(placed).toEqual(saved);

    const readPassage = createPassageReader([statute], "law");
    expect(placed.map(readPassage)).toEqual([
      "m^-1(3e)",
      "the words behind it",
    ]);
  });

  test("words that are not at the position stay as they were saved", () => {
    const read = createPassageReader([paragraph("p", rate)], "law");
    const mark = markOn("p", rendered, "1025");
    expect(read({ ...mark, quote: "1026" })).toBe("1026");
    expect(read({ ...mark, blockAnchorId: "gone" })).toBe("1025");
    expect(read({ ...mark, endOffset: 900 })).toBe("1025");
  });

  test("a passage keeps its letters, and its span leads back to them", async () => {
    const part = fc.oneof(
      fc.constantFrom("rate ", "10", "m", ") ", "s", "7 ", "§ 5 ").map(text),
      fc.constantFrom("25", "-6", "− 6", "2,5", "1)", "a").map(raised),
      fc.constantFrom("3", "*)").map(noteMark),
    );
    await assertProperty(
      "a passage keeps its letters, and its span leads back to them",
      fc.property(
        fc.array(part, { minLength: 1, maxLength: 8 }),
        fc.nat(),
        fc.nat(),
        (inlines, first, second) => {
          const source = plainTextOf(inlines);
          const startOffset = first % source.length;
          const endOffset =
            startOffset + 1 + (second % (source.length - startOffset));
          const quote = source.slice(startOffset, endOffset);
          const reading = inlineReading(inlines, "law");
          const read = createPassageReader(
            [paragraph("p", inlines)],
            "law",
          )({
            blockAnchorId: "p",
            endOffset,
            quote,
            startOffset,
          });
          const letters = (value: string) =>
            value.replaceAll(/[\^\s]/gu, "").replaceAll("−", "-");
          expect(letters(read)).toBe(letters(quote));
          if (reading === null || quote.trim() === "") {
            return;
          }
          const span = readingSpanOf(reading, { startOffset, endOffset });
          const back = renderedSpanOf(reading, span);
          expect(letters(source.slice(back.startOffset, back.endOffset))).toBe(
            letters(quote),
          );
        },
      ),
    );
  });
});
