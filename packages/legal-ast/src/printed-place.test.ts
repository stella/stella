import { describe, expect, test } from "bun:test";

import type { Block } from "./document-ast";
import { printedPlaceFinder } from "./printed-place";

const paragraph = (id: string, text: string): Block => ({
  id,
  anchorId: id,
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
});

const row = (id: string, cells: readonly string[]): Block => ({
  id,
  anchorId: id,
  type: "table",
  rows: [
    cells.map((text) => ({
      inlines: [{ type: "text", text }],
      plainText: text,
    })),
  ],
  plainText: cells.join(" "),
});

const LEAD = "own funds of at least ";
const TAIL = " for a service provider of the second class";
const place = { before: LEAD, printed: "150 000", after: TAIL };

describe("a printed number is found by the words around it", () => {
  test("with its offsets, whatever id the block now has", () => {
    for (const id of ["block-1", "block-9"]) {
      expect(
        printedPlaceFinder([
          paragraph("block-0", "An opening sentence."),
          paragraph(id, `${LEAD}150 000${TAIL}`),
        ])(place),
      ).toEqual({
        type: "found",
        blockId: id,
        pieceId: id,
        start: LEAD.length,
        end: LEAD.length + "150 000".length,
      });
    }
  });

  test("not for two numbers that were one when it was noted", () => {
    const find = printedPlaceFinder([
      paragraph("p", "No more than 2025 1 700 mg in a sample."),
    ]);
    const words = { before: "No more than", after: "700 mg in a sample" };
    expect(find({ ...words, printed: "20251" })).toEqual({ type: "missing" });
    expect(find({ ...words, printed: "2025 1" })).toMatchObject({
      type: "found",
    });
  });

  test("with the words that belong to it", () => {
    const find = printedPlaceFinder([
      paragraph("p", "Notice is given within 5 days of receipt, or 15 days."),
    ]);
    expect(
      find({ before: "within", printed: "5 days", after: "of receipt" }),
    ).toMatchObject({
      type: "found",
      start: "Notice is given within ".length,
      end: "Notice is given within 5 days".length,
    });
  });

  test("across cells, and with other spaces and punctuation", () => {
    const found = printedPlaceFinder([
      row("t", ["Own  funds", "of at least:", "150\u00a0000"]),
      paragraph("p", "For a service-provider of the SECOND class."),
    ])(place);
    expect(found).toEqual({
      type: "found",
      blockId: "t",
      pieceId: "table:t:0:2",
      start: 0,
      end: 7,
    });
  });

  test("never where the words stand twice", () => {
    const text = `${LEAD}150 000${TAIL}`;
    expect(
      printedPlaceFinder([paragraph("a", text), paragraph("b", text)])(place),
    ).toEqual({ type: "ambiguous" });
  });

  test.each([
    ["another number in the same words", `${LEAD}125 000${TAIL}`],
    ["the same digits as a fraction", `${LEAD}150,000${TAIL}`],
    ["the end of a longer number", `${LEAD}1 2150 000${TAIL}`],
    ["the number in other words", `a fine of 150 000${TAIL}`],
  ])("not for %s", (_name, text) => {
    expect(printedPlaceFinder([paragraph("p", text)])(place)).toEqual({
      type: "missing",
    });
  });

  test("not where the number runs over a border", () => {
    expect(
      printedPlaceFinder([row("t", [`${LEAD}150`, `000${TAIL}`])])(place),
    ).toEqual({ type: "missing" });
  });

  test("not without any words, or without a number", () => {
    const find = printedPlaceFinder([paragraph("p", "150 000 words")]);
    expect(find({ before: " ", printed: "150 000", after: "" })).toEqual({
      type: "missing",
    });
    expect(find({ before: "", printed: " ", after: "words" })).toEqual({
      type: "missing",
    });
  });
});
