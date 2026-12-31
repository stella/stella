import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "darkline",
  capability: "Opening Darkline WebAssembly documents",
  owner: [
    "apps/api/src/lib/files/darkline-document.ts",
    "apps/api/src/lib/files/darkline-page-editor.ts",
    "apps/mobile/src/components/document-viewer/pdf-pages.tsx",
    "apps/web/src/lib/pdf/page-editor/page-editor-transform.ts",
    "apps/web/src/lib/pdf/page-editor/content-edit.ts",
    "apps/web/src/lib/pdf/content-font-loader.ts",
    "apps/web/src/lib/pdf/bundle/generate-bundle.ts",
    "apps/web/src/lib/pdf/parse-attachments.ts",
    "apps/web/src/lib/pdf/pdf-search.ts",
    "apps/web/src/lib/pdf/view-lines.ts",
    "apps/web/src/workers/pdf-content-worker.ts",
    "apps/web/src/workers/pdf-bundle-worker.ts",
    "apps/web/src/workers/pdf-page-editor-worker.ts",
    "apps/web/src/workers/pdf-page-text-worker.ts",
    "apps/web/src/workers/pdf-preview-worker.ts",
    "apps/web/src/workers/pdf-search-worker.ts",
    "apps/web/src/workers/pdf-viewer-worker.ts",
    "apps/web/src/workers/raster-pdf-worker.ts",
    "packages/case-law-parsers/src/court-pdf-text.ts",
    "packages/pdf-engine/",
  ],
  summary:
    "The workers and mobile viewer initialize the engine once per runtime and release each document when its consumer finishes.",
  enforcement: {
    kind: "import",
    specifiers: ["@stll/pdf-engine"],
    // Image readers and page writers that open no uploaded document.
    open: [
      "@stll/pdf-engine/image-header",
      "@stll/pdf-engine/image-pdf",
      "@stll/pdf-engine/png-pixels",
      "@stll/pdf-engine/signatures",
      "@stll/pdf-engine/test-fixture",
    ],
    allowed: [
      {
        path: "apps/api/src/lib/billing/invoice-pdf/typst/worker.ts",
        reason: "The invoice renderer uses the shared DejaVu font.",
      },
      {
        path: "apps/api/src/lib/files/pdf-signing/stamp-font.ts",
        reason: "Signature stamps use the shared font files and notices.",
      },
      {
        path: "apps/web/e2e/anonymized-export/main.ts",
        reason:
          "The browser harness independently reads text, metadata and attachments from the masked export.",
      },
      {
        path: "apps/web/e2e/helpers/invoice-files.ts",
        reason:
          "Playwright reads the text of a downloaded invoice to compare it with the stored one.",
      },
      {
        path: "apps/web/e2e/helpers/pdf.ts",
        reason:
          "Playwright reads page rotations and text back from the PDFs a journey saved.",
      },
      {
        path: "apps/web/e2e/specs/pdf-save-and-sign.spec.ts",
        reason:
          "Playwright reopens the downloaded version to verify page rotations before signing.",
      },
      {
        path: "apps/web/e2e/specs/verification-review.spec.ts",
        reason:
          "Creates a deterministic text fixture for the claim navigation journey.",
      },
      {
        path: "apps/web/src/lib/pdf/page-geometry.fixture.ts",
        reason:
          "Shares typed geometry readback between Bun and browser tests of emitted PDF pages.",
      },
      {
        path: "apps/web/src/lib/anonymize/pdf-anonymization.fixture.ts",
        reason:
          "Bun geometry tests open the real reader directly to supply the same glyph buffers as the browser worker.",
      },
      {
        path: "apps/mobile/src/native/pdf-engine.ts",
        reason:
          "Reads the bundled Wasm asset in native slices for the mobile viewer. Only the DOM viewer initializes the engine.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
