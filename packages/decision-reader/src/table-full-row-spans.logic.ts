import type { TableCell } from "@stll/legal-ast/document-ast";

/** The widest span a browser lays out, whatever the source states. */
const MAX_COL_SPAN = 1000;

type Rows = readonly (readonly Pick<TableCell, "colSpan" | "rowSpan">[])[];

type RowLayout = {
  /** Columns with a cell in this row, those held by a cell above included. */
  covered: number;
  /** One cell that shares its row with nothing from above or below. */
  isSingleCell: boolean;
  /** The column each of the row's own cells starts in. */
  starts: number[];
};

/** Lays the cells out as HTML does: each in its row's next free column. */
const layOutRows = (rows: Rows): { rows: RowLayout[]; width: number } => {
  // Rows each column is still held for by a cell above.
  let held: number[] = [];
  let width = 0;

  const layouts = rows.map((row) => {
    const isFree = held.every((remaining) => remaining === 0);
    const next = held.map((remaining) => Math.max(0, remaining - 1));
    let covered = held.filter((remaining) => remaining > 0).length;
    const starts: number[] = [];
    let column = 0;
    for (const { colSpan = 1, rowSpan = 1 } of row) {
      while ((held.at(column) ?? 0) > 0) {
        column += 1;
      }
      starts.push(column);
      const end = column + Math.min(colSpan, MAX_COL_SPAN);
      for (; column < end; column += 1) {
        if ((held.at(column) ?? 0) === 0) {
          covered += 1;
        }
        next[column] = Math.max(next.at(column) ?? 0, rowSpan - 1);
      }
    }
    held = next;
    width = Math.max(width, column);
    return {
      covered,
      isSingleCell:
        isFree &&
        row.length === 1 &&
        row.every(({ rowSpan = 1 }) => rowSpan === 1),
      starts,
    };
  });

  return { rows: layouts, width };
};

export type TableLayout = {
  /**
   * The table's width for each row that is a single cell, `undefined` for
   * every other row.
   *
   * A note under the figures or a group heading often states no span. Left in
   * the first column, its text takes the width from the other columns. A row
   * that holds a cell from above keeps its own spans, as does a cell that
   * reaches into the rows below.
   */
  fullRowSpans: (number | undefined)[];
  /**
   * Whether two rows cover a different number of columns, so that a cell may
   * stand under a heading that is not its own. A row that is a single cell
   * runs across the whole table, and a row with nothing in it says nothing.
   */
  isUneven: boolean;
  /** The column each cell starts in, row by row. */
  starts: number[][];
};

/** All that a table's spans say, from one walk over them. */
export const tableLayout = (rows: Rows): TableLayout => {
  const { rows: layouts, width } = layOutRows(rows);
  const widths = new Set<number>();
  for (const { covered, isSingleCell } of layouts) {
    if (!isSingleCell && covered > 0) {
      widths.add(covered);
    }
  }
  return {
    fullRowSpans: layouts.map(({ isSingleCell }) =>
      isSingleCell ? Math.min(width, MAX_COL_SPAN) : undefined,
    ),
    isUneven: widths.size > 1,
    starts: layouts.map(({ starts }) => starts),
  };
};
