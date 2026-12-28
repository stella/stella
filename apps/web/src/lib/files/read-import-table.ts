import { Result } from "better-result";

import { ZipError } from "@stll/docx-core/zip";
import {
  CSV_DELIMITERS,
  CSV_PARSE_STATUS,
  parseCSVWithMetadata,
} from "@stll/spreadsheet/csv";
import { readXlsxRows, XlsxReadError } from "@stll/spreadsheet/read-xlsx";

import { ClientOperationError } from "@/lib/errors/client";

const MAX_ROWS = 10_001;
const MAX_COLUMNS = 256;
export const MAX_IMPORT_TABLE_BYTES = 5 * 1024 * 1024;

export const exceedsImportTableLimits = (error: unknown) =>
  (ClientOperationError.is(error) && error.action === "import-table-limit") ||
  (ZipError.is(error) &&
    [
      "entry-too-large",
      "too-many-entries",
      "total-too-large",
      "compression-ratio",
    ].includes(error.reason));

const oversized = () =>
  new ClientOperationError({
    action: "import-table-limit",
    message: "Import table exceeds its size limits",
  });

const invalid = () =>
  new ClientOperationError({
    action: "read-import-table",
    message: "Unsupported or oversized import table",
  });

const readDelimited = (text: string, tsv: boolean) => {
  // Count separators only in the first logical record, outside quoted cells.
  const counts = new Map<string, number>();
  let quoted = false;
  for (const ch of text.trimStart()) {
    if (ch === '"') {
      quoted = !quoted;
    }
    if (quoted) {
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      break;
    }
    if (ch === "," || ch === ";" || ch === "\t") {
      counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
  }
  let delimiter: (typeof CSV_DELIMITERS)[number] = ",";
  for (const candidate of CSV_DELIMITERS) {
    if ((counts.get(candidate) ?? 0) > (counts.get(delimiter) ?? 0)) {
      delimiter = candidate;
    }
  }
  if (tsv) {
    delimiter = "\t";
  }
  const parsed = parseCSVWithMetadata(text, { delimiter, maxRows: MAX_ROWS });
  if (parsed.status === CSV_PARSE_STATUS.ROW_LIMIT_EXCEEDED) {
    return oversized();
  }
  return parsed.status === CSV_PARSE_STATUS.SUCCESS ? parsed : invalid();
};

const readWorkbook = async (bytes: ArrayBuffer) => {
  const table = await readXlsxRows(bytes, {
    maxRows: MAX_ROWS,
    maxColumns: MAX_COLUMNS,
  });
  if (table.isErr()) {
    if (XlsxReadError.is(table.error)) {
      return table.error.reason === "limit" ? oversized() : invalid();
    }
    return table.error;
  }
  return {
    rows: table.value.map(({ cells }) =>
      cells.map((cell) => cell?.value ?? ""),
    ),
    rowNumbers: table.value.map(({ rowNumber }) => rowNumber),
  };
};

const parseTable = async (file: File) => {
  if (file.size > MAX_IMPORT_TABLE_BYTES) {
    return oversized();
  }
  if (!file.size || !/\.(?:csv|tsv|xlsx)$/iu.test(file.name)) {
    return invalid();
  }
  const bytes = await file.arrayBuffer();
  const parsed = /\.xlsx$/iu.test(file.name)
    ? await readWorkbook(bytes)
    : readDelimited(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        /\.tsv$/iu.test(file.name),
      );
  if (ClientOperationError.is(parsed) || ZipError.is(parsed)) {
    return parsed;
  }
  // Excel can emit trailing formatting-only cells after the exported table.
  // Never shift interior blanks or discard a nonempty field beyond the headers.
  for (const row of parsed.rows) {
    while (row.length && !row.at(-1)?.trim()) {
      row.pop();
    }
  }
  const [headers = [], ...rows] = parsed.rows;
  const rowNumbers = parsed.rowNumbers.slice(1);
  const width = headers.length;
  if (width > MAX_COLUMNS) {
    return oversized();
  }
  if (
    !width ||
    !rows.length ||
    headers.some((cell) => cell.includes("\0")) ||
    rows.some(
      (row) => row.length > width || row.some((cell) => cell.includes("\0")),
    )
  ) {
    return invalid();
  }
  return { headers, rows, rowNumbers };
};

export const readImportTableWithRows = async (file: File) => {
  const table = await Result.tryPromise(async () => await parseTable(file));
  if (table.isErr()) {
    return Result.err(table.error.cause);
  }
  return ClientOperationError.is(table.value) || ZipError.is(table.value)
    ? Result.err(table.value)
    : Result.ok(table.value);
};
export const readImportTable = async (
  file: File,
): Promise<Result<string[][], unknown>> => {
  const table = await readImportTableWithRows(file);
  if (table.isErr()) {
    return Result.err(table.error);
  }
  return Result.ok([table.value.headers, ...table.value.rows]);
};
