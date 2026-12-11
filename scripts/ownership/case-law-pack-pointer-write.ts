import type { OwnershipEntry } from "../ownership-types.ts";

const RECORDS_MOVED =
  "returns `packPointersMoved: packPointersMovedSql` from the update and passes its rows to `recordMovedCorpusPackRefsTx` in the same transaction.";

export default {
  id: "case-law-pack-pointer-write",
  capability: "Writing a decision's pack member pointers",
  owner: ["apps/api/src/lib/legal-search/corpus-pack-refs.ts"],
  summary:
    "A decision's `text_s3_key`, `normalized_s3_key`, `ast_s3_key` and `source_raw_s3_key` are what keeps a pack alive: corpus upload cleanup deletes a pack once no `case_law_corpus_pack_refs` row names it. A pointer moved without its references either pins a pack nothing reads or lets cleanup delete one a row still reads. Every update that may move one returns the owner's `packPointersMovedSql` and records the moved rows through `recordMovedCorpusPackRefsTx` in its transaction, one statement only when a pointer changed; an insert or a settlement records through the corpus upload intents. Payloads built elsewhere (the ingestion row update, withdrawal, erasure, supplement absorption) are outside this syntax check, which covers literal writes.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/case-law"],
    table: "caseLawDecisions",
    columns: [
      "textS3Key",
      "normalizedS3Key", // gitleaks:allow -- a column name, not a secret
      "astS3Key",
      "sourceRawS3Key",
    ],
    allowed: [
      {
        path: "apps/api/src/lib/legal-search/case-law-raw-layout.ts",
        reason: `The raw layout moves a row's raw pointer to its own prefix and ${RECORDS_MOVED}`,
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-projectability-write.ts",
        reason: `The projectability owner writes a decision's corpus pointers with its content hash and ${RECORDS_MOVED}`,
      },
      {
        path: "apps/api/src/lib/scheduler/tasks/case-law-redaction-tombstone-backfill.ts",
        reason: `The redaction tombstone clears the pointers of the rows it redacts and ${RECORDS_MOVED}`,
      },
    ],
  },
} as const satisfies OwnershipEntry;
