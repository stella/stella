import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-docx-suggestion-drafts",
  introducedBy: "20261223134517_docx_suggestion_drafts",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "docx_suggestions",
      constraintName: "docx_suggestions_edit_session_fk",
    },
    {
      tableName: "docx_suggestions",
      constraintName: "docx_suggestions_draft_pending_check",
    },
  ],
} satisfies OnlineMigrationEntry;
