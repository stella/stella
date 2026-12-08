import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-held-decision-attachments-declaring-idx",
  introducedBy: "20261208114002_case_law_held_attachment_declaring_index",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      name: "case_law_held_decision_attachments_declaring_idx",
      introducedBy: { type: "code", owner: "src/db/online-migrations.ts" },
      tableName: "case_law_held_decision_attachments",
      isUnique: false,
      createSql:
        "CREATE INDEX CONCURRENTLY \"case_law_held_decision_attachments_declaring_idx\" ON public.case_law_held_decision_attachments USING btree (source_id, source_document_id) WHERE (declared_identifiers <> '[]'::jsonb)",
      definitionBody:
        "ON public.case_law_held_decision_attachments USING btree (source_id, source_document_id) WHERE (declared_identifiers <> '[]'::jsonb)",
    },
  ],
} satisfies OnlineMigrationEntry;
