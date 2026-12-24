import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "library-revision-write",
  capability: "Recording a revision of a library edition with its files",
  owner: ["apps/api/src/lib/library/revision-files.ts"],
  summary:
    "A later revision is built from the files the earlier one lists, so a revision stored without its complete list loses text. recordLibraryRevision stores the revision, its files and its reading job as one.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/library"],
    table: "libraryRevisions",
    columns: ["revisionNumber"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
