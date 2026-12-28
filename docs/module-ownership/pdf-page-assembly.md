# Assembling PDF pages, from images included

Generated from `scripts/ownership/pdf-page-assembly.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                       | Owner                  | Enforcement                         | Summary                                                                                                                                                                                         |
| ---------------------------------------------------------------- | ---------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pdf-page-assembly` — Assembling PDF pages, from images included | `packages/pdf-engine/` | import `pdf-lib`, `pdfkit`, `jspdf` | `imagePagesToPdf` writes one page per image within the shared pixel limit and the caller's byte budget; `createPdfSources` assembles pages of existing files. No other PDF library is imported. |
