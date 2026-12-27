import { Result, TaggedError } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { parseStreamingXml } from "@stll/docx-core/xml";
import type { XmlElement } from "@stll/docx-core/xml";
import { ZipArchive, ZipError } from "@stll/docx-core/zip";

import { XLSX_LIMITS } from "./limits.ts";

type ReadOptions = { maxRows: number; maxColumns: number };

export class XlsxReadError extends TaggedError("XlsxReadError")<{
  reason: "limit" | "invalid" | "formula" | "error-cell";
  message: string;
}> {}

const invalid = (reason: XlsxReadError["reason"] = "invalid") =>
  new XlsxReadError({ reason, message: "Unsupported worksheet data" });

const oversized = () => invalid("limit");

const children = (parent: XmlElement, name: string) =>
  parent.elements?.filter((node) => node.name?.split(":").at(-1) === name) ??
  [];

const singleChild = (parent: XmlElement, name: string) => {
  const matches = children(parent, name);
  return matches.length === 1 ? matches.at(0) : undefined;
};

const part = async (archive: ZipArchive, path: string, root: string) => {
  const entry = archive.entry(path);
  if (!entry) {
    return invalid();
  }
  const parsed = parseStreamingXml(await entry.text());
  if (parsed.status !== "parsed") {
    return invalid();
  }
  return singleChild(parsed.value, root) ?? invalid();
};

const textContent = (node: XmlElement) =>
  node.elements
    ?.map((child) => String(child.text ?? child.cdata ?? ""))
    .join("") ?? "";

const richText = (node: XmlElement) => {
  // A string is either a plain value or a sequence of formatted runs.
  // Phonetic annotations are separate from the displayed value.
  const plain = children(node, "t");
  const runs = children(node, "r");
  if (plain.length > 1 || (plain.length && runs.length)) {
    return invalid();
  }
  const text = plain.at(0);
  if (text) {
    return textContent(text);
  }
  const values: string[] = [];
  for (const run of runs) {
    const value = singleChild(run, "t");
    if (!value) {
      return invalid();
    }
    values.push(textContent(value));
  }
  return values.join("");
};

const readWorkbook = async (bytes: ArrayBuffer, options: ReadOptions) => {
  const archive = await ZipArchive.read(bytes, {
    limits: {
      maxEntries: 512,
      maxEntryBytes: 8 * 1024 * 1024,
      maxTotalBytes: 16 * 1024 * 1024,
    },
  });
  const book = await part(archive, "xl/workbook.xml", "workbook");
  if (XlsxReadError.is(book)) {
    return book;
  }
  const sheets = singleChild(book, "sheets");
  if (!sheets) {
    return invalid();
  }
  const sheet = children(sheets, "sheet").find(
    (s) => (s.attributes?.["state"] ?? "visible") === "visible",
  );
  if (!sheet) {
    return invalid();
  }
  const ids = Object.entries(sheet.attributes ?? {}).filter(([key]) =>
    key.endsWith(":id"),
  );
  const id = ids.at(0)?.[1];
  if (ids.length !== 1 || typeof id !== "string" || !id) {
    return invalid();
  }
  const relations = await part(
    archive,
    "xl/_rels/workbook.xml.rels",
    "Relationships",
  );
  if (XlsxReadError.is(relations)) {
    return relations;
  }
  const links = children(relations, "Relationship").filter(
    (rel) => rel.attributes?.["Id"] === id,
  );
  const target = links.at(0)?.attributes?.["Target"];
  if (
    links.length !== 1 ||
    links.at(0)?.attributes?.["TargetMode"] === "External" ||
    typeof target !== "string" ||
    !/^(?:\/xl\/)?worksheets\/[\w.-]+\.xml$/u.test(target)
  ) {
    return invalid();
  }
  const strings: string[] = [];
  if (archive.has("xl/sharedStrings.xml")) {
    const shared = await part(archive, "xl/sharedStrings.xml", "sst");
    if (XlsxReadError.is(shared)) {
      return shared;
    }
    for (const entry of children(shared, "si")) {
      const value = richText(entry);
      if (XlsxReadError.is(value)) {
        return value;
      }
      strings.push(value);
    }
  }
  const worksheet = await part(
    archive,
    target.startsWith("/") ? target.slice(1) : `xl/${target}`,
    "worksheet",
  );
  if (XlsxReadError.is(worksheet)) {
    return worksheet;
  }
  const data = singleChild(worksheet, "sheetData");
  if (!data) {
    return invalid();
  }
  return worksheetRecords({ data, strings, options });
};

type Cell = {
  type: "inlineStr" | "s" | "n" | "str" | "d" | "b";
  value: string;
};

const readCell = (
  cell: XmlElement,
  strings: string[],
): Cell | XlsxReadError => {
  const type = cell.attributes?.["t"] ?? "n";
  if (children(cell, "f").length) {
    return invalid("formula");
  }
  if (type === "e") {
    return invalid("error-cell");
  }
  const values = children(cell, "v");
  const inline = children(cell, "is");
  if (type === "inlineStr") {
    const text = inline.at(0);
    if (values.length || inline.length !== 1 || !text) {
      return invalid();
    }
    const value = richText(text);
    return XlsxReadError.is(value) ? value : { type, value };
  }
  if (values.length > 1 || inline.length) {
    return invalid();
  }
  const token = values.at(0);
  const value = token ? textContent(token) : "";
  if (type === "s") {
    if (!token) {
      return { type, value: "" };
    }
    const index = parseIntegerToken(value, { sign: "unsigned" }).unwrapOr(-1);
    const text = strings[index];
    return text === undefined ? invalid() : { type, value: text };
  }
  if (type === "n" || type === "str" || type === "d" || type === "b") {
    return { type, value };
  }
  return invalid();
};

const position = (ref: string) => {
  const match = /^([A-Z]{1,3})([1-9]\d*)$/u.exec(ref);
  const letters = match?.at(1);
  if (!letters) {
    return null;
  }
  let column = 0;
  for (const letter of letters) {
    column = column * 26 + (letter.codePointAt(0) ?? 0) - 64;
  }
  const row = parseIntegerToken(match?.at(2), {
    sign: "unsigned",
    max: XLSX_LIMITS.rows,
  });
  return row.isErr() || column > XLSX_LIMITS.columns
    ? null
    : { column, row: row.value };
};

type SheetRow = { rowNumber: number; cells: (Cell | null)[] };
type WorksheetOptions = {
  data: XmlElement;
  strings: string[];
  options: ReadOptions;
};

const worksheetRecords = ({ data, strings, options }: WorksheetOptions) => {
  let remaining = 8 * 1024 * 1024;
  // Bound sparse padding independently of the uncompressed XML size.
  let slots = 4 * 1024 * 1024;
  const rows: SheetRow[] = [];
  let previous = 0;
  for (const row of children(data, "row")) {
    const cells: SheetRow["cells"] = [];
    const declared = row.attributes?.["r"];
    let number =
      declared === undefined
        ? undefined
        : parseIntegerToken(String(declared), { sign: "unsigned" }).unwrapOr(
            -1,
          );
    let lastColumn = 0;
    for (const cell of children(row, "c")) {
      const ref = cell.attributes?.["r"];
      const at = ref === undefined ? null : position(String(ref));
      if (ref !== undefined && !at) {
        return invalid();
      }
      if (at) {
        // With no row attribute, the first explicit reference fixes the
        // physical row for every cell, including earlier unlabelled cells.
        number ??= at.row;
        if (at.row !== number || at.column <= lastColumn) {
          return invalid();
        }
      }
      const column = at?.column ?? lastColumn + 1;
      if (column > XLSX_LIMITS.columns) {
        return invalid();
      }
      lastColumn = column;
      const parsed = readCell(cell, strings);
      if (XlsxReadError.is(parsed)) {
        return parsed;
      }
      // A reference can repeat a shared string without adding ZIP bytes.
      remaining -= parsed.value.length;
      if (remaining < 0) {
        return oversized();
      }
      if (column > options.maxColumns) {
        // Excel can style blank cells far beyond the exported columns.
        if (parsed.value.trim()) {
          return oversized();
        }
        continue;
      }
      slots -= column - cells.length;
      if (slots < 0) {
        return oversized();
      }
      while (cells.length < column - 1) {
        cells.push(null);
      }
      cells.push(parsed);
    }
    const rowNumber = number ?? previous + 1;
    if (rowNumber <= previous || rowNumber > XLSX_LIMITS.rows) {
      return invalid();
    }
    previous = rowNumber;
    if (cells.some((cell) => cell?.value.trim())) {
      rows.push({ rowNumber, cells });
    }
    if (rows.length > options.maxRows) {
      return oversized();
    }
  }
  return rows;
};

/** Read the first visible sheet without evaluating formulas or rendering formats. */
export const readXlsxRows = async (
  bytes: ArrayBuffer,
  options: ReadOptions,
) => {
  if (
    !Number.isSafeInteger(options.maxRows) ||
    !Number.isSafeInteger(options.maxColumns) ||
    options.maxRows < 1 ||
    options.maxRows > XLSX_LIMITS.rows ||
    options.maxColumns < 1 ||
    options.maxColumns > XLSX_LIMITS.columns
  ) {
    return Result.err(oversized());
  }
  const result = await Result.tryPromise(
    async () => await readWorkbook(bytes, options),
  );
  if (result.isErr()) {
    const { cause } = result.error;
    return Result.err(ZipError.is(cause) ? cause : invalid());
  }
  return XlsxReadError.is(result.value)
    ? Result.err(result.value)
    : Result.ok(result.value);
};
