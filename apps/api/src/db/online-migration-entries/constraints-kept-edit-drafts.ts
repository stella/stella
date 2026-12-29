import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-kept-edit-drafts",
  introducedBy: "20261229114243_kept_edit_drafts",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "desktop_edit_sessions",
      constraintName: "desktop_edit_sessions_close_reason_check",
    },
    {
      tableName: "desktop_edit_sessions",
      constraintName: "desktop_edit_sessions_document_check",
    },
  ],
} satisfies OnlineMigrationEntry;
