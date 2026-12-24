import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "docx-editor-snapshot",
  capability: "Writing a matter document from its editor to store it",
  owner: ["apps/web/src/components/docx/editor-snapshot.ts"],
  summary:
    "The editor tells its host of a change some time after it was made, and " +
    "calls its changes saved once it has written them. " +
    "`takeEditorSnapshot` notes the changes the editor still holds before it " +
    "writes the document, so the document counts as changed until the caller " +
    "learns that the bytes were stored. `holdsUnwrittenChanges` tells whether " +
    "the editor holds any.",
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
