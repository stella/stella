import type { TableCell } from "@stll/legal-ast/document-ast";

import { isAmount } from "./table-amount.logic";
import type { TableLayout } from "./table-full-row-spans.logic";

type Rows = readonly (readonly Pick<
  TableCell,
  "colSpan" | "header" | "plainText" | "rowSpan"
>[])[];

/** `0101` names a thing; its digits are not read as a quantity. */
const CODE = /^0\p{Nd}/u;
/** What a table prints where there is no figure. */
const NO_FIGURE = /^[-\u2010-\u2015\u2212]?$/u;

/** One figure is no column to line up. */
const MIN_AMOUNTS = 2;

type PlacedCell = Rows[number][number] & { column: number; rowIndex: number };

/** The cells of one column alone, by the column they stand in. */
const cellsByColumn = (
  rows: Rows,
  { fullRowSpans, starts }: TableLayout,
): Map<number, PlacedCell[]> => {
  const columns = new Map<number, PlacedCell[]>();
  for (const [rowIndex, row] of rows.entries()) {
    if (fullRowSpans[rowIndex] !== undefined) {
      continue;
    }
    for (const [cellIndex, cell] of row.entries()) {
      const column = starts[rowIndex]?.[cellIndex];
      if (column === undefined || (cell.colSpan ?? 1) > 1) {
        continue;
      }
      const cells = columns.get(column) ?? [];
      cells.push({ ...cell, column, rowIndex });
      columns.set(column, cells);
    }
  }
  return columns;
};

/**
 * The columns that hold amounts and nothing else under their headings, which
 * line up by their last digit. The first column names its row, and a column
 * with words among the figures stays as it is. In a table whose rows are
 * uneven nobody knows which column a figure belongs to.
 */
export const tableAmountColumns = (
  rows: Rows,
  layout: TableLayout,
): ReadonlySet<number> => {
  const amounts = new Set<number>();
  if (layout.isUneven) {
    return amounts;
  }
  const columns = cellsByColumn(rows, layout);
  // Words above the first figure of the table are its headings.
  let firstFigureRow = rows.length;
  for (const [column, cells] of columns) {
    const figure = cells.find(({ plainText }) => isAmount(plainText));
    if (column > 0 && figure !== undefined) {
      firstFigureRow = Math.min(firstFigureRow, figure.rowIndex);
    }
  }
  const firstBodyRow = Math.max(1, firstFigureRow);
  for (const [column, cells] of columns) {
    const body = cells.filter(
      ({ header, plainText, rowIndex }) =>
        header !== true &&
        (rowIndex >= firstBodyRow || isAmount(plainText)) &&
        !NO_FIGURE.test(plainText.trim()),
    );
    if (
      column > 0 &&
      body.length >= MIN_AMOUNTS &&
      body.every(
        ({ plainText }) => isAmount(plainText) && !CODE.test(plainText.trim()),
      )
    ) {
      amounts.add(column);
    }
  }
  return amounts;
};

/** Whether column `first` only counts the rows that column `second` names. */
const isCountOf = (
  first: readonly PlacedCell[],
  second: readonly PlacedCell[],
): boolean => {
  // A running number is printed as `3` or `3.`.
  const numbers = first.map(({ plainText }) =>
    plainText.trim().replace(/\.$/u, ""),
  );
  // A row above may number the columns, and then it starts with 1 as well.
  const top = numbers.lastIndexOf("1");
  const firstRow = first[top]?.rowIndex;
  if (firstRow === undefined || numbers.length - top < 2) {
    return false;
  }
  const names = second.filter(({ rowIndex }) => rowIndex >= firstRow);
  return (
    numbers.slice(top).every((number, index) => number === String(index + 1)) &&
    names.length === numbers.length - top &&
    names.every(({ plainText }) => /\p{L}/u.test(plainText))
  );
};

/**
 * How many columns at the start can stay in view while the others scroll: the
 * first, and the second too where the first only numbers the rows. A cell
 * that starts in one of them and covers others would either hide them or
 * leave a hole; a row that runs across the whole table does neither.
 */
export const heldColumnCount = (rows: Rows, layout: TableLayout): 0 | 1 | 2 => {
  const { fullRowSpans, starts } = layout;
  const standsAlone = (column: number) =>
    rows.every(
      (row, rowIndex) =>
        fullRowSpans[rowIndex] !== undefined ||
        row.every(
          ({ colSpan = 1 }, cellIndex) =>
            starts[rowIndex]?.[cellIndex] !== column || colSpan === 1,
        ),
    );
  if (!standsAlone(0)) {
    return 0;
  }
  const columns = cellsByColumn(rows, layout);
  return standsAlone(1) && isCountOf(columns.get(0) ?? [], columns.get(1) ?? [])
    ? 2
    : 1;
};
