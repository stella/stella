import { escapeCSV } from "@stll/spreadsheet/csv";

export const activityCsv = (rows: readonly (readonly string[])[]) =>
  `\uFEFF${rows.map((row) => row.map(escapeCSV).join(",")).join("\r\n")}\r\n`;
