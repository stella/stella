import type { OnlineMigrationEntry } from "../online-migration-entry";

// The suggestions one edit session applied, read by each of its saves, by its
// finish and by the foreign key when the session is deleted.
export default {
  id: "indexes-docx-suggestion-drafts",
  introducedBy: "20261224110410_docx_suggestion_drafts",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "docx_suggestions_edit_session_idx" ON public."docx_suggestions" USING btree ("edit_session_id") WHERE "edit_session_id" IS NOT NULL`,
      definitionBody: `ON public.docx_suggestions USING btree (edit_session_id) WHERE (edit_session_id IS NOT NULL)`,
      introducedBy: "20261224110410_docx_suggestion_drafts",
      isUnique: false,
      name: "docx_suggestions_edit_session_idx",
      tableName: "docx_suggestions",
    },
  ],
} satisfies OnlineMigrationEntry;
