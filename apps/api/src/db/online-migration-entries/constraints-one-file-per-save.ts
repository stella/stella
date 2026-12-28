import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-one-file-per-save",
  introducedBy: "20261228200000_one_file_per_save",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "buffer_object_cleanup_intents",
      constraintName: "buffer_object_cleanup_status_check",
    },
  ],
} satisfies OnlineMigrationEntry;
