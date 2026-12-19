import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "darkline",
  capability: "Opening Darkline WebAssembly documents",
  owner: [
    "apps/api/src/lib/files/darkline-document.ts",
    "apps/api/src/lib/files/darkline-page-editor.ts",
    "apps/mobile/src/components/document-viewer/pdf-pages.tsx",
    "apps/web/src/lib/pdf/page-editor/page-editor-transform.ts",
    "apps/web/src/lib/pdf/pdf-search.ts",
    "apps/web/src/workers/pdf-page-editor-worker.ts",
    "apps/web/src/workers/pdf-preview-worker.ts",
    "apps/web/src/workers/pdf-search-worker.ts",
    "apps/web/src/workers/raster-pdf-worker.ts",
  ],
  summary:
    "The workers and mobile viewer initialize the engine once per runtime and release each document when its consumer finishes.",
  enforcement: {
    kind: "import",
    specifiers: ["@stll/pdf-engine"],
    allowed: [
      {
        path: "apps/mobile/src/native/pdf-engine.ts",
        reason:
          "Reads the bundled Wasm asset in native slices for the mobile viewer. Only the DOM viewer initializes the engine.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
