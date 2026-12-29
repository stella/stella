import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { CSV_PARSE_STATUS, parseCSVWithMetadata } from "@stll/spreadsheet/csv";

import type { SourceItem } from "./linked-schema";
import { detectMatterExport } from "./matter-export";

type Layout = {
  kind: "matter" | SourceItem["kind"];
  fields: string[];
};

const lineFields: readonly string[] = [
  "description",
  "amountMinor",
  "vatRateBps",
  "vatTreatment",
  "exemptionReason",
];

// A named table determines the record kind. Reject unexpected columns rather
// than silently dropping data during conversion to the strict manifests.
const layouts: readonly (readonly [string, Layout])[] = [
  ["matters.csv", { kind: "matter", fields: ["name", "client", "reference"] }],
  [
    "contacts.csv",
    {
      kind: "contact",
      fields: ["type", "displayName", "email", "phone", "notes"],
    },
  ],
  ["documents.csv", { kind: "document", fields: ["fileName"] }],
  [
    "tasks.csv",
    { kind: "task", fields: ["name", "dueDate", "priority", "status"] },
  ],
  [
    "time.csv",
    {
      kind: "time",
      fields: [
        "dateWorked",
        "timezoneId",
        "durationMinutes",
        "narrative",
        "billable",
      ],
    },
  ],
  [
    "invoices.csv",
    {
      kind: "invoice",
      fields: [
        "invoiceDate",
        "dueDate",
        "currency",
        "invoiceNumber",
        "reference",
        "notes",
        ...lineFields,
      ],
    },
  ],
];

export const migrationTables = layouts.map(([name]) => name);

const MAX_RECORDS = 10_000;
const MAX_COLUMNS = 256;
const integerFields: readonly string[] = [
  "durationMinutes",
  "amountMinor",
  "vatRateBps",
];

const cellValue = (column: string, value: string) => {
  if (integerFields.includes(column)) {
    const number = parseIntegerToken(value);
    return number.isOk() ? number.value : null;
  }
  if (column === "billable") {
    if (value === "true" || value === "false") {
      return value === "true";
    }
    return null;
  }
  return value;
};

const convertRow = (
  kind: Layout["kind"],
  fields: string[],
  cells: string[],
) => {
  const values = new Map<string, unknown>();
  const line = new Map<string, unknown>();
  for (const [index, column] of fields.entries()) {
    const cell = cells[index]?.trim();
    if (!column || !cell) {
      continue;
    }
    const value = cellValue(column, cell);
    if (value === null) {
      return null;
    }
    if (kind === "invoice" && lineFields.includes(column)) {
      line.set(column, value);
    } else {
      values.set(column, value);
    }
  }
  if (kind !== "matter") {
    values.set("kind", kind);
  }
  if (kind === "invoice") {
    values.set("line", Object.fromEntries(line));
  }
  return Object.fromEntries(values);
};

const tableFields = (layout: Layout, headers: string[]) => {
  if (layout.kind === "matter") {
    const report = detectMatterExport(headers);
    if (report === "ambiguous") {
      return null;
    }
    if (report) {
      const fields = headers.map(() => "");
      for (const [name, column] of Object.entries(report.mapping)) {
        if (column >= 0) {
          fields[column] = name;
        }
      }
      return { fields, source: report.source };
    }
  }
  const fields = headers.map((cell) => cell.trim());
  const allowed = new Set(["id", ...layout.fields]);
  if (layout.kind !== "matter") {
    allowed.add("matterId");
  }
  if (
    fields.some((name) => !allowed.has(name)) ||
    new Set(fields).size !== fields.length
  ) {
    return null;
  }
  return { fields, source: fields.indexOf("id") };
};

/** CSV text is decoded at the same bounded UTF-8 boundary as JSON. */
export const migrationRows = (path: string, text: string) => {
  const layout = layouts.find(([name]) => path === name)?.[1];
  const csv = parseCSVWithMetadata(text, {
    delimiter: ",",
    maxRows: MAX_RECORDS + 1,
  });
  if (!layout || csv.status !== CSV_PARSE_STATUS.SUCCESS) {
    return null;
  }
  const [headers, ...rows] = csv.rows;
  if (
    !headers ||
    headers.length === 0 ||
    !rows.length ||
    headers.length > MAX_COLUMNS
  ) {
    return null;
  }
  const columns = tableFields(layout, headers);
  if (!columns || columns.source < 0) {
    return null;
  }
  const result: Record<string, unknown>[] = [];
  for (const cells of rows) {
    if (cells.length > headers.length) {
      return null;
    }
    const record = convertRow(layout.kind, columns.fields, cells);
    if (!record) {
      return null;
    }
    result.push({ ...record, id: cells[columns.source]?.trim() });
  }
  return result;
};
