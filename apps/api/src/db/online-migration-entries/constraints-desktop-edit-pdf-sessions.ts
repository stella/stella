import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-desktop-edit-pdf-sessions",
  introducedBy: "20270101142051_desktop_edit_pdf_sessions",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "desktop_edit_sessions",
      constraintName: "desktop_edit_sessions_file_type_check",
    },
  ],
} satisfies OnlineMigrationEntry;
