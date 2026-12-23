# Assembling the parts of an XLSX package

Generated from `scripts/ownership/spreadsheet-parts.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                    | Owner                              | Enforcement                                     | Summary                                                                                                                                                                                  |
| ------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spreadsheet-parts` — Assembling the parts of an XLSX package | `packages/spreadsheet/src/xlsx.ts` | literal pattern `spreadsheetml\.worksheet\+xml` | The worksheet content type names a new workbook's sheet part, so a second writer cannot be added without it. Code that edits an existing workbook keeps that workbook's own declaration. |
