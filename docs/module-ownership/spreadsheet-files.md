# Writing XLSX workbooks and reading or writing CSV

Generated from `scripts/ownership/spreadsheet-files.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                              | Owner                   | Enforcement              | Summary                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | ----------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spreadsheet-files` — Writing XLSX workbooks and reading or writing CSV | `packages/spreadsheet/` | import `xlsx`, `exceljs` | `tableToXlsx` and `tableToCsv` write one table with typed cells and refuse what a worksheet cannot hold; `escapeCSV` guards every CSV cell against formula evaluation. Callers keep only the mapping from their own data to cells. |
