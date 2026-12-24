import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "docx-editor-snapshot",
  capability: "Storing a matter document from its editor",
  owner: ["apps/web/src/components/docx/editor-snapshot.ts"],
  summary:
    "The editor tells its host of a change some time after it was made, and " +
    "calls its changes saved once it has written them. " +
    "`storeEditorDocument` reads the editor before it writes and again after " +
    "the server answered, alone calls the document stored, and says with " +
    "every answer what the server still lacks. `createDocumentRecord` follows " +
    "the editor through its ref and tells the same at any time, also once the " +
    "editor has left the page.",
  enforcement: {
    kind: "member-call",
    method: "save",
    within: ["apps/web/src/components/docx/"],
    allowed: [
      {
        path: "apps/web/src/components/docx/app-docx-editor.dom.test.tsx",
        reason: "Reads the document the editor writes; stores nothing.",
      },
      {
        path: "apps/web/src/components/docx/docx-document-comments.dom.test.tsx",
        reason: "Reads the document the editor writes; stores nothing.",
      },
      {
        path: "apps/web/src/components/docx/folio-release.dom.test.tsx",
        reason: "Reads the document the editor writes; stores nothing.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
