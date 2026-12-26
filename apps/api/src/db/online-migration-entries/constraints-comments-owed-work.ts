import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-comments-owed-work",
  introducedBy: "20261226103000_document_comment_mentions",
  lifecycle: "pending",
  type: "constraints",
  values: [{ tableName: "owed_work", constraintName: "owed_work_kind_check" }],
} satisfies OnlineMigrationEntry;
