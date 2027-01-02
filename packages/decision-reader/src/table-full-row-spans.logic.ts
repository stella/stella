import type { TableCell } from "@stll/legal-ast/document-ast";

/** The widest span a browser lays out, whatever the source states. */
const MAX_COL_SPAN = 1000;

/**
 * The table's width for each row that is a single cell, `undefined` for every
 * other row.
 *
 * A note under the figures or a group heading often states no span. Left in
 * the first column, its text takes the width from the other columns. A row
 * that holds a cell from above keeps its own spans, as does a cell that
 * reaches into the rows below.
 */
export const tableFullRowSpans = (
  rows: readonly (readonly Pick<TableCell, "colSpan" | "rowSpan">[])[],
): (number | undefined)[] => {
  // Rows each column is still held for by a cell above, as HTML lays it out.
  let held: number[] = [];
  let width = 0;

  const isFullRow = rows.map((row) => {
    const isFree = held.every((remaining) => remaining === 0);
    const next = held.map((remaining) => Math.max(0, remaining - 1));
    let column = 0;
    for (const { colSpan = 1, rowSpan = 1 } of row) {
      while ((held.at(column) ?? 0) > 0) {
        column += 1;
      }
      const end = column + Math.min(colSpan, MAX_COL_SPAN);
      for (; column < end; column += 1) {
        next[column] = Math.max(next.at(column) ?? 0, rowSpan - 1);
      }
    }
    held = next;
    width = Math.max(width, column);
    const isSingleCell =
      row.length === 1 && row.every(({ rowSpan = 1 }) => rowSpan === 1);
    return isFree && isSingleCell;
  });

  return isFullRow.map((isFull) =>
    isFull ? Math.min(width, MAX_COL_SPAN) : undefined,
  );
};
