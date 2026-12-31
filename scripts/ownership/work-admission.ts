import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "work-admission",
  capability: "Admitting process-bound work",
  owner: ["apps/api/src/lib/load/work-admission.ts"],
  summary:
    "Memory-heavy work carries a short-lived admission proof from a named process pool. Only the current consumers may mint proofs.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/load/work-admission"],
    names: ["admitWork"],
    allowed: [
      {
        path: "apps/api/src/lib/files/read-untrusted-file.ts",
        reason: "Admits bounded parser work for files read on request.",
      },
      {
        path: "apps/api/src/lib/files/office-evidence.ts",
        reason: "Office evidence extraction holds the heavy-sidecar pool.",
      },
      {
        path: "apps/api/src/lib/file-scan/scan-upload.ts",
        reason: "Upload security scans hold the file-scan pool.",
      },
      {
        path: "apps/api/src/lib/files/gotenberg.ts",
        reason: "Image, text and CSV preview renders hold the pdf-render pool.",
      },
      {
        path: "apps/api/src/lib/files/file-thumbnail.ts",
        reason: "PDF first-page thumbnail renders hold the pdf-render pool.",
      },
      {
        path: "apps/api/src/lib/files/document-mask-search.ts",
        reason:
          "Searches of a document for the listed terms hold the document-mask pool.",
      },
      {
        path: "apps/api/src/lib/web-search/native-reader.ts",
        reason:
          "PDF text of a page the chat reads holds the heavy-sidecar pool.",
      },
      {
        path: "apps/api/src/handlers/chat/tools/execute/sandbox/run-sandbox.ts",
        reason: "Chat scripts hold the chat-script pool.",
      },
      {
        path: "apps/api/src/lib/file-scan/docx-parser-host.ts",
        reason: "Bounded DOCX parser workers hold the docx-light pool.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
