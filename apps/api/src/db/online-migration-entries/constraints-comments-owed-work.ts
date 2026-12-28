import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-comments-owed-work",
  introducedBy: "20261227124000_held_upload_work",
  lifecycle: "pending",
  type: "constraints",
  values: [{ tableName: "owed_work", constraintName: "owed_work_kind_check" }],
} satisfies OnlineMigrationEntry;
