import { escapeCSV } from "./csv.ts";

type CellPresentation = {
  /** Cell background as ARGB hex, e.g. `FFFEF3E2`. */
  fill?: string;
  /** Shown as a cell note; `author` is whom the application names for it. */
  note?: { author: string; text: string };
};

export type SpreadsheetTextCell = CellPresentation & {
  type: "text";
  /** Always written as text, whatever character it starts with. */
  text: string;
  /** Absolute URL the cell opens. Never derive it from untrusted cell text. */
  hyperlink?: string;
};

type SpreadsheetNumberCell = CellPresentation & {
  type: "number";
  value: number;
  /** The number as people read it: the CSV value and the width measure. */
  text: string;
  /** Excel format code, e.g. `#,##0.00`. Without one the reader decides. */
  numberFormat?: string;
};

type SpreadsheetDateCell = CellPresentation & {
  type: "date";
  /** A calendar date, `YYYY-MM-DD`. It has no time zone, so none can shift it. */
  value: string;
  /** The date as people read it: the CSV value and the width measure. */
  text: string;
  /**
   * Excel format code. Without one the reader's own short date is used.
   * Escape literal dots, as Excel does (`dd\.mm\.yyyy`): some readers take a
   * bare dot in a date for fractions of a second.
   */
  numberFormat?: string;
};

export type SpreadsheetCell =
  SpreadsheetTextCell | SpreadsheetNumberCell | SpreadsheetDateCell;

export type SpreadsheetTable = {
  columns: readonly { header: string }[];
  rows: readonly (readonly SpreadsheetCell[])[];
  /**
   * Last row, set in bold and kept outside the filter so that filtering and
   * sorting leave it in place. The caller computes it with its own rounding.
   */
  totals?: readonly SpreadsheetCell[];
};

/** The rows below the header, the totals row last. */
export const bodyRows = ({
  rows,
  totals,
}: SpreadsheetTable): readonly (readonly SpreadsheetCell[])[] =>
  totals === undefined ? rows : [...rows, totals];

/** The table as RFC 4180 CSV, every cell guarded against formula evaluation. */
export const tableToCsv = (table: SpreadsheetTable): string =>
  [
    table.columns.map(({ header }) => header),
    ...bodyRows(table).map((row) => row.map(({ text }) => text)),
  ]
    .map((cells) => cells.map(escapeCSV).join(","))
    .join("\n");
