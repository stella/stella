import { describe, expect, test } from "bun:test";

import {
  cellTaggedText,
  keepsBracketMarks,
  unwrapCellTranslation,
} from "./translate-marks";

describe("keepsBracketMarks", () => {
  test("accepts text without marks", () => {
    expect(keepsBracketMarks("No penalty", "Keine Vertragsstrafe")).toBe(true);
  });

  test("accepts a translated mark with the same number", () => {
    expect(
      keepsBracketMarks(
        "There is no penalty [page 20]",
        "Neexistuje žádná pokuta [strana 20]",
      ),
    ).toBe(true);
  });

  test("rejects a dropped mark", () => {
    expect(keepsBracketMarks("No penalty [page 20]", "Keine Strafe")).toBe(
      false,
    );
  });

  test("rejects a changed or reordered mark", () => {
    expect(keepsBracketMarks("A [p. 2] B [p. 5]", "A [p. 5] B [p. 2]")).toBe(
      false,
    );
    expect(keepsBracketMarks("A [page 20]", "A [page 21]")).toBe(false);
  });

  test("rejects numbers regrouped within a mark", () => {
    expect(keepsBracketMarks("A [pages 1, 23]", "A [Seiten 12, 3]")).toBe(
      false,
    );
    expect(keepsBracketMarks("A [pages 1, 23]", "A [Seiten 1, 23]")).toBe(true);
  });
});

describe("unwrapCellTranslation", () => {
  test("returns the text between an intact marker pair", () => {
    expect(unwrapCellTranslation(cellTaggedText("Keine Strafe [S. 2]"))).toBe(
      "Keine Strafe [S. 2]",
    );
    expect(
      unwrapCellTranslation(` ${cellTaggedText("Line one\nLine two")}\n`),
    ).toBe("Line one\nLine two");
  });

  test("rejects a reply whose marker pair is missing or broken", () => {
    expect(unwrapCellTranslation("Keine Strafe")).toBeNull();
    expect(
      unwrapCellTranslation("[[stella-translation:cell]]Keine Strafe"),
    ).toBeNull();
    expect(
      unwrapCellTranslation(`Note: ${cellTaggedText("Keine Strafe")}`),
    ).toBeNull();
  });

  test("rejects an empty text and a marker inside the text", () => {
    expect(unwrapCellTranslation(cellTaggedText("  "))).toBeNull();
    expect(
      unwrapCellTranslation(cellTaggedText(cellTaggedText("Keine Strafe"))),
    ).toBeNull();
  });
});
