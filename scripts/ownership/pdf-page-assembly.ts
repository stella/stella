import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "pdf-page-assembly",
  capability: "Assembling PDF pages, from images included",
  owner: ["packages/pdf-engine/"],
  summary:
    "`imagePagesToPdf` writes one page per image within the shared pixel " +
    "limit and the caller's byte budget; `createPdfSources` assembles pages " +
    "of existing files. No other PDF library is imported.",
  enforcement: {
    kind: "import",
    specifiers: ["pdf-lib", "pdfkit", "jspdf"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
