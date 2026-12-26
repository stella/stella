import { parseStreamingXml } from "@stll/docx-core/xml";
import type { XmlElement } from "@stll/docx-core/xml";
import { ZipArchive } from "@stll/docx-core/zip";
import {
  CSV_DELIMITERS,
  CSV_PARSE_STATUS,
  parseCSVWithMetadata,
} from "@stll/spreadsheet/csv";

import { ClientOperationError } from "@/lib/errors/client";

const MAX_ROWS = 10_001;
const MAX_COLUMNS = 256;
const MAX_BYTES = 5 * 1024 * 1024;

const invalid = (): never => {
  throw new ClientOperationError({
    action: "read-import-table",
    message: "Unsupported or oversized import table",
  });
};

const readDelimited = (text: string, tsv: boolean) => {
  // Count separators only in the first logical record, outside quoted cells.
  const counts = new Map<string, number>();
  let quoted = false;
  for (const ch of text) {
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
  return parsed.status === CSV_PARSE_STATUS.SUCCESS ? parsed.rows : invalid();
};

const children = (parent: XmlElement, name: string) =>
  parent.elements?.filter((node) => node.name?.split(":").at(-1) === name) ??
  [];

const part = async (archive: ZipArchive, path: string, root: string) => {
  const entry = archive.entry(path) ?? invalid();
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
  const type = cell.attributes?.t;
  if (children(cell, "f").length || type === "e") {
    return invalid();
  }
  if (type === "inlineStr") {
    return richText(children(cell, "is")[0] ?? invalid());
  }
  if (!value) {
    return "";
  }
  const raw = textContent(value);
  if (type !== "s") {
    return raw;
  }
  return /^\d+$/u.test(raw) ? (strings[Number(raw)] ?? invalid()) : invalid();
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
  const sheets = children(book, "sheets")[0] ?? invalid();
  const sheet =
    children(sheets, "sheet").find(
      (s) => !s.attributes?.state || s.attributes.state === "visible",
    ) ?? invalid();
  const id =
    Object.entries(sheet.attributes ?? {}).find(([key]) =>
      key.endsWith(":id"),
    )?.[1] ?? invalid();
  const relations = await part(
    archive,
    "xl/_rels/workbook.xml.rels",
    "Relationships",
  );
  const target = children(relations, "Relationship").find(
    (rel) => rel.attributes?.Id === id,
  )?.attributes?.Target;
  if (
    typeof target !== "string" ||
    !/^(?:\/xl\/)?worksheets\/[\w.-]+\.xml$/u.test(target)
  ) {
    return invalid();
  }
  const strings = archive.has("xl/sharedStrings.xml")
    ? children(await part(archive, "xl/sharedStrings.xml", "sst"), "si").map(
        richText,
      )
    : [];
  const worksheet = await part(
    archive,
    target.startsWith("/") ? target.slice(1) : `xl/${target}`,
    "worksheet",
  );
  const data = children(worksheet, "sheetData")[0] ?? invalid();
  let remaining = 8 * 1024 * 1024;
  const rows: string[][] = [];
  for (const row of children(data, "row")) {
    const values: string[] = [];
    for (const cell of children(row, "c")) {
      const ref = cell.attributes?.r;
      if (ref !== undefined) {
        const letters =
          /^([A-Z]{1,3})[1-9]\d*$/u.exec(String(ref))?.[1] ?? invalid();
        let column = 0;
        for (const letter of letters) {
          column = column * 26 + (letter.codePointAt(0) ?? invalid()) - 64;
        }
        if (column <= values.length || column > MAX_COLUMNS) {
          return invalid();
        }
        while (values.length < column - 1) {
          values.push("");
        }
      }
      if (values.length >= MAX_COLUMNS) {
        return invalid();
      }
      const value = cellValue(cell, strings);
      // A single shared string can be referenced by many cells.
      remaining -= value.length;
      if (remaining < 0) {
        return invalid();
      }
      values.push(value);
    }
    if (values.some((v) => v.trim())) {
      rows.push(values);
    }
    if (rows.length > MAX_ROWS) {
      return invalid();
    }
  }
  return rows;
};

export const readImportTable = async (file: File): Promise<string[][]> => {
  if (
    !file.size ||
    file.size > MAX_BYTES ||
    !/\.(?:csv|tsv|xlsx)$/iu.test(file.name)
  ) {
    return invalid();
  }
  const bytes = await file.arrayBuffer();
  const rows = /\.xlsx$/iu.test(file.name)
    ? await readWorkbook(bytes)
    : readDelimited(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        /\.tsv$/iu.test(file.name),
      );
  const width = rows[0]?.length ?? 0;
  if (
    !width ||
    width > MAX_COLUMNS ||
    rows.length < 2 ||
    rows.some(
      (row) => row.length > width || row.some((cell) => cell.includes("\0")),
    )
  ) {
    return invalid();
  }
  return rows;
};
