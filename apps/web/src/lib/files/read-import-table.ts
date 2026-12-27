import { Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { parseStreamingXml } from "@stll/docx-core/xml";
import type { XmlElement } from "@stll/docx-core/xml";
import { ZipArchive, ZipError } from "@stll/docx-core/zip";
import {
  CSV_DELIMITERS,
  CSV_PARSE_STATUS,
  parseCSVWithMetadata,
} from "@stll/spreadsheet/csv";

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

const children = (parent: XmlElement, name: string) =>
  parent.elements?.filter((node) => node.name?.split(":").at(-1) === name) ??
  [];

const part = async (archive: ZipArchive, path: string, root: string) => {
  const entry = archive.entry(path);
  if (!entry) {
    return invalid();
  }
  const parsed = parseStreamingXml(await entry.text());
  if (parsed.status !== "parsed") {
    return invalid();
  }
  return children(parsed.value, root)[0] ?? invalid();
};

const textContent = (node: XmlElement) =>
  node.elements
    ?.map((child) => String(child.text ?? child.cdata ?? ""))
    .join("") ?? "";

const richText = (node: XmlElement) =>
  [node, ...children(node, "r")]
    .flatMap((run) => children(run, "t"))
    .map(textContent)
    .join("");

const cellValue = (cell: XmlElement, strings: string[]) => {
  const value = children(cell, "v")[0];
  const type = cell.attributes?.["t"];
  if (children(cell, "f").length || type === "e") {
    return invalid();
  }
  if (type === "inlineStr") {
    const inline = children(cell, "is")[0];
    return inline ? richText(inline) : invalid();
  }
  if (!value) {
    return "";
  }
  const raw = textContent(value);
  if (type !== "s") {
    return raw;
  }
  return /^\d+$/u.test(raw)
    ? (strings[parseIntegerToken(raw, { sign: "unsigned" }).unwrapOr(-1)] ??
        invalid())
    : invalid();
};

const readWorkbook = async (bytes: ArrayBuffer) => {
  const archive = await ZipArchive.read(bytes, {
    limits: {
      maxEntries: 512,
      maxEntryBytes: 8 * 1024 * 1024,
      maxTotalBytes: 16 * 1024 * 1024,
    },
  });
  const book = await part(archive, "xl/workbook.xml", "workbook");
  if (ClientOperationError.is(book)) {
    return book;
  }
  const sheets = children(book, "sheets")[0];
  if (!sheets) {
    return invalid();
  }
  const sheet = children(sheets, "sheet").find(
    (s) => (s.attributes?.["state"] ?? "visible") === "visible",
  );
  if (!sheet) {
    return invalid();
  }
  const id = Object.entries(sheet.attributes ?? {}).find(([key]) =>
    key.endsWith(":id"),
  )?.[1];
  if (typeof id !== "string") {
    return invalid();
  }
  const relations = await part(
    archive,
    "xl/_rels/workbook.xml.rels",
    "Relationships",
  );
  if (ClientOperationError.is(relations)) {
    return relations;
  }
  const target = children(relations, "Relationship").find(
    (rel) => rel.attributes?.["Id"] === id,
  )?.attributes?.["Target"];
  if (
    typeof target !== "string" ||
    !/^(?:\/xl\/)?worksheets\/[\w.-]+\.xml$/u.test(target)
  ) {
    return invalid();
  }
  const strings: string[] = [];
  if (archive.has("xl/sharedStrings.xml")) {
    const shared = await part(archive, "xl/sharedStrings.xml", "sst");
    if (ClientOperationError.is(shared)) {
      return shared;
    }
    for (const entry of children(shared, "si")) {
      strings.push(richText(entry));
    }
  }
  const worksheet = await part(
    archive,
    target.startsWith("/") ? target.slice(1) : `xl/${target}`,
    "worksheet",
  );
  if (ClientOperationError.is(worksheet)) {
    return worksheet;
  }
  const data = children(worksheet, "sheetData")[0];
  if (!data) {
    return invalid();
  }
  return worksheetRecords(data, strings);
};

const worksheetRecords = (data: XmlElement, strings: string[]) => {
  let remaining = 8 * 1024 * 1024;
  const rows: string[][] = [];
  const rowNumbers: number[] = [];
  let previous = 0;
  for (const row of children(data, "row")) {
    const number = parseIntegerToken(
      String(row.attributes?.["r"] ?? previous + 1),
      { sign: "unsigned" },
    ).unwrapOr(-1);
    if (!Number.isInteger(number) || number <= previous || number > 1_048_576) {
      return invalid();
    }
    previous = number;
    const values: string[] = [];
    let beyondLimit = false;
    for (const cell of children(row, "c")) {
      const value = cellValue(cell, strings);
      if (ClientOperationError.is(value)) {
        return value;
      }
      // A styled blank may be thousands of columns past the actual table.
      // Keep that position out of memory and reject any later data on the row.
      const issue = beyondLimit ? oversized() : alignCell(values, cell);
      if (issue) {
        if (issue.action === "import-table-limit" && !value.trim()) {
          beyondLimit = true;
          continue;
        }
        return issue;
      }
      // A single shared string can be referenced by many cells.
      remaining -= value.length;
      if (remaining < 0) {
        return oversized();
      }
      values.push(value);
    }
    if (values.some((v) => v.trim())) {
      rows.push(values);
      rowNumbers.push(number);
    }
    if (rows.length > MAX_ROWS) {
      return oversized();
    }
  }
  return { rows, rowNumbers };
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
  if (ClientOperationError.is(parsed)) {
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
  return ClientOperationError.is(table.value)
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

const alignCell = (values: string[], cell: XmlElement) => {
  const ref = cell.attributes?.["r"];
  if (ref !== undefined) {
    const letters = /^([A-Z]{1,3})[1-9]\d*$/u.exec(String(ref))?.[1];
    if (!letters) {
      return invalid();
    }
    let column = 0;
    for (const letter of letters) {
      column = column * 26 + (letter.codePointAt(0) ?? 0) - 64;
    }
    if (column <= values.length) {
      return invalid();
    }
    if (column > MAX_COLUMNS) {
      return oversized();
    }
    while (values.length < column - 1) {
      values.push("");
    }
  }
  if (values.length >= MAX_COLUMNS) {
    return oversized();
  }
  return null;
};
