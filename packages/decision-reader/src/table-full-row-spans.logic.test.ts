import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { tableFullRowSpans } from "./table-full-row-spans.logic";

type Cell = { colSpan?: number | undefined; rowSpan?: number | undefined };

/** Places cells as HTML does: each in the row's next column nobody holds. */
const layOut = (rows: readonly (readonly Cell[])[]) => {
  const slots = new Map<string, number>();
  const starts: string[] = [];
  let width = 0;
  for (const [rowIndex, row] of rows.entries()) {
    let column = 0;
    for (const { colSpan = 1, rowSpan = 1 } of row) {
      while (slots.has(`${rowIndex}:${column}`)) {
        column += 1;
      }
      starts.push(`${rowIndex}:${column}`);
      const end = column + colSpan;
      for (; column < end; column += 1) {
        for (let down = rowIndex; down < rowIndex + rowSpan; down += 1) {
          const slot = `${down}:${column}`;
          slots.set(slot, (slots.get(slot) ?? 0) + 1);
        }
      }
      width = Math.max(width, column);
    }
  }
  const overlaps = [...slots].flatMap(([slot, count]) =>
    count > 1 ? [slot] : [],
  );
  return { overlaps, starts, width };
};

const drawn = (rows: readonly (readonly Cell[])[]) => {
  const spans = tableFullRowSpans(rows);
  return rows.map((row, rowIndex) =>
    row.map((cell, index) =>
      index === row.length - 1
        ? { ...cell, colSpan: spans[rowIndex] ?? cell.colSpan }
        : cell,
    ),
  );
};

const cells = (count: number): Cell[] =>
  Array.from({ length: count }, () => ({}));

test("only a row of one cell covers the table", () => {
  expect(tableFullRowSpans([cells(3), cells(5), cells(1)])).toEqual([
    undefined,
    undefined,
    5,
  ]);
});

test("a single cell beside or reaching into other rows keeps its span", () => {
  expect(
    tableFullRowSpans([[{}, { rowSpan: 2 }], [{}], [{ rowSpan: 2 }], cells(2)]),
  ).toEqual([undefined, undefined, undefined, undefined]);
});

test("a span never exceeds what a browser lays out", () => {
  expect(
    tableFullRowSpans([[{ colSpan: 1000 }, { colSpan: 1000 }], [{}]]),
  ).toEqual([undefined, 1000]);
});

test("widening a row moves no cell and adds no column", async () => {
  const span = fc.option(fc.integer({ min: 2, max: 5 }), { nil: undefined });
  await assertProperty(
    "widening a row moves no cell and adds no column",
    fc.property(
      fc.array(
        fc.array(fc.record({ colSpan: span, rowSpan: span }), { maxLength: 5 }),
        { maxLength: 7 },
      ),
      (rows) => {
        expect(layOut(drawn(rows))).toEqual(layOut(rows));
      },
    ),
  );
});
