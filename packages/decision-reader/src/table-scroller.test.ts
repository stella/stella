import { expect, test } from "bun:test";

import { tableScrollerLabel } from "./table-scroller";

const row = (...cells: string[]) => cells.map((plainText) => ({ plainText }));

test("a table is called by its first words", () => {
  expect(tableScrollerLabel([row("", " "), row("Item ", "", "Rate")])).toBe(
    "Item, Rate",
  );
});

test("a table without words has no name rather than an empty one", () => {
  expect(tableScrollerLabel([])).toBeUndefined();
  expect(tableScrollerLabel([row("", " ")])).toBeUndefined();
});
