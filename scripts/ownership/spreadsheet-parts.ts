import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "spreadsheet-parts",
  capability: "Assembling the parts of an XLSX package",
  owner: ["packages/spreadsheet/src/xlsx.ts"],
  summary:
    "The worksheet content type names a new workbook's sheet part, so a " +
    "second writer cannot be added without it. Code that edits an existing " +
    "workbook keeps that workbook's own declaration.",
  enforcement: {
    kind: "literal-pattern",
    pattern: String.raw`spreadsheetml\.worksheet\+xml`,
    allowed: [],
  },
} as const satisfies OwnershipEntry;
