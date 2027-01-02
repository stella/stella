import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { tableLayout } from "./table-full-row-spans.logic";

const tableFullRowSpans = (rows: Parameters<typeof tableLayout>[0]) =>
  tableLayout(rows).fullRowSpans;
const hasUnevenRows = (rows: Parameters<typeof tableLayout>[0]) =>
  tableLayout(rows).isUneven;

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

test("rows that cover the same columns are even", () => {
  expect(hasUnevenRows([])).toBe(false);
  expect(hasUnevenRows([cells(3), cells(3)])).toBe(false);
  // A heading over two columns, beside one that reaches into the next row.
  expect(
    hasUnevenRows([[{ rowSpan: 2 }, { colSpan: 2 }], cells(2), cells(3)]),
  ).toBe(false);
  // A group heading, a note and a row with nothing in it.
  expect(hasUnevenRows([cells(1), cells(3), [], cells(3), cells(1)])).toBe(
    false,
  );
});

test("a row that covers fewer or more columns makes the table uneven", () => {
  // Headings whose spans are missing, as over the grades of a pay table.
  expect(hasUnevenRows([cells(3), cells(9), cells(11), cells(11)])).toBe(true);
  expect(hasUnevenRows([cells(3), cells(2)])).toBe(true);
  // One cell of its own, beside one from above: it does not run across.
  expect(hasUnevenRows([[{ rowSpan: 2 }, {}, {}], cells(1)])).toBe(true);
  // The row ends before a later column that is held from above.
  expect(hasUnevenRows([[{}, {}, { rowSpan: 2 }], cells(1)])).toBe(true);
});

/** A table without gaps: every slot belongs to exactly one cell. */
const tiled = fc
  .record({
    cuts: fc.array(
      fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 4 }),
      { minLength: 1, maxLength: 5 },
    ),
    width: fc.integer({ min: 2, max: 8 }),
  })
  .map(({ cuts, width }) =>
    // Two rows at a time, each cell in both or split into one above the other.
    cuts.flatMap((spans) => {
      const upper: Cell[] = [];
      const lower: Cell[] = [];
      let column = 0;
      for (let index = 0; column < width; index += 1) {
        const colSpan = Math.min(
          spans[index % spans.length] ?? 1,
          width - column,
        );
        if (colSpan % 2 === 0) {
          upper.push({ colSpan, rowSpan: 2 });
        } else {
          upper.push({ colSpan });
          lower.push({ colSpan });
        }
        column += colSpan;
      }
      return [upper, lower];
    }),
  );

test("spans that fill the table are even, one lost column is not", async () => {
  await assertProperty(
    "spans that fill the table are even, one lost column is not",
    fc.property(tiled, fc.nat(), (rows, seed) => {
      expect(hasUnevenRows(rows)).toBe(false);

      const width = layOut(rows).width;
      const full = Array.from({ length: width }, () => ({}));
      const short = full.slice(0, 1 + (seed % (width - 1)));
      // A single cell runs across, so the shortest row that counts has two.
      expect(hasUnevenRows([...rows, full, short])).toBe(short.length > 1);
    }),
  );
});
