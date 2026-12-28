import { Result, TaggedError } from "better-result";

import { parsePlainDate, Temporal } from "@stll/time";

import type { SpreadsheetTable } from "./table.ts";
import { bodyRows } from "./table.ts";
import { stripInvalidXmlChars } from "./xml-text.ts";

/**
 * What one Excel worksheet holds. A workbook past any of these opens with a
 * repair prompt that discards data, so the writer refuses it.
 */
export const XLSX_LIMITS = {
  /** Rows of a worksheet, the header and totals rows included. */
  rows: 1_048_576,
  columns: 16_384,
  /** UTF-16 code units of one cell's or note's text. */
  cellText: 32_767,
  /** UTF-16 code units of a worksheet name. */
  worksheetName: 31,
} as const;

export class XlsxRefusedError extends TaggedError("XlsxRefusedError")<{
  message: string;
  reason:
    "rows" | "columns" | "cell-text" | "worksheet-name" | "number" | "date";
}> {}

const FORBIDDEN_NAME_CHARS = /[[\]:*?/\\]/gu;

/**
 * `value` as a worksheet name Excel accepts: forbidden characters become
 * spaces and the name is cut to its length limit. A name with nothing left is
 * `fallback`.
 */
export const toWorksheetName = (value: string, fallback: string): string => {
  let name = stripInvalidXmlChars(
    value.replace(FORBIDDEN_NAME_CHARS, " "),
  ).trim();
  // Excel rejects a name with an apostrophe at either end.
  while (name.startsWith("'")) {
    name = name.slice(1);
  }
  // The cut may split a surrogate pair; its first half is dropped.
  name = stripInvalidXmlChars(name.slice(0, XLSX_LIMITS.worksheetName));
  while (name.endsWith("'")) {
    name = name.slice(0, -1);
  }
  return name.trim().length > 0 ? name : fallback;
};

const isWorksheetName = (name: string): boolean =>
  name.trim().length > 0 &&
  name.length <= XLSX_LIMITS.worksheetName &&
  !/[[\]:*?/\\]/u.test(name) &&
  !name.startsWith("'") &&
  !name.endsWith("'") &&
  stripInvalidXmlChars(name) === name;

/**
 * Excel's day 0. Its day 1 is 1900-01-01, and it counts a 29 February 1900 that
 * never was, so from March 1900 on days run from 1899-12-30.
 */
const DAY_ZERO = Temporal.PlainDate.from("1899-12-30");
/** 1900-03-01, the first day that count holds for. */
const FIRST_SERIAL = 61;

/** Excel's day number for a `YYYY-MM-DD` date, or `null` if it has none. */
export const dateSerial = (value: string): number | null => {
  const date = parsePlainDate(value);
  if (date === null) {
    return null;
  }
  const serial = DAY_ZERO.until(date, { largestUnit: "day" }).days;
  return serial >= FIRST_SERIAL ? serial : null;
};

const refuse = (reason: XlsxRefusedError["reason"], message: string) =>
  Result.err(new XlsxRefusedError({ reason, message }));

const overflowsCell = (value: string): boolean =>
  value.length > XLSX_LIMITS.cellText &&
  stripInvalidXmlChars(value).length > XLSX_LIMITS.cellText;

/** Whether Excel can hold the table, checked before any of it is written. */
export const checkXlsxLimits = (
  table: SpreadsheetTable,
  worksheetName: string,
): Result<void, XlsxRefusedError> => {
  if (!isWorksheetName(worksheetName)) {
    return refuse(
      "worksheet-name",
      `A worksheet name has 1 to ${XLSX_LIMITS.worksheetName} characters, none of []:*?/\\, and no apostrophe at either end`,
    );
  }
  const rows = bodyRows(table);
  if (rows.length + 1 > XLSX_LIMITS.rows) {
    return refuse(
      "rows",
      `The table has ${rows.length + 1} rows, above the ${XLSX_LIMITS.rows} one worksheet holds`,
    );
  }
  if (
    table.columns.length > XLSX_LIMITS.columns ||
    rows.some((row) => row.length > XLSX_LIMITS.columns)
  ) {
    return refuse(
      "columns",
      `The table has more than the ${XLSX_LIMITS.columns} columns one worksheet holds`,
    );
  }
  if (table.columns.some(({ header }) => overflowsCell(header))) {
    return refuse(
      "cell-text",
      `A header is longer than the ${XLSX_LIMITS.cellText} characters one cell holds`,
    );
  }
  for (const [index, row] of rows.entries()) {
    for (const cell of row) {
      const written = cell.type === "text" ? cell.text : "";
      if (overflowsCell(written) || overflowsCell(cell.note?.text ?? "")) {
        return refuse(
          "cell-text",
          `Row ${index + 2} has a cell or note longer than the ${XLSX_LIMITS.cellText} characters one holds`,
        );
      }
      if (cell.type === "number" && !Number.isFinite(cell.value)) {
        return refuse(
          "number",
          `Row ${index + 2} has a number that is not finite`,
        );
      }
      if (cell.type === "date" && dateSerial(cell.value) === null) {
        return refuse(
          "date",
          `Row ${index + 2} has a date that is not YYYY-MM-DD from 1900-03-01 on`,
        );
      }
    }
  }
  return Result.ok();
};
