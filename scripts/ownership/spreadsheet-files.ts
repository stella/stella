import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "spreadsheet-files",
  capability: "Writing XLSX workbooks and reading or writing CSV",
  owner: ["packages/spreadsheet/"],
  summary:
    "`tableToXlsx` and `tableToCsv` write one table with typed cells and " +
    "refuse what a worksheet cannot hold; `escapeCSV` guards every CSV cell " +
    "against formula evaluation. Callers keep only the mapping from their " +
    "own data to cells.",
  enforcement: {
    kind: "import",
    specifiers: ["xlsx", "exceljs"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
