import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-chat-message-rewrites-kept-for",
  introducedBy: "20261219073719_matter_derived_record_holds",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "chat_message_rewrites",
      constraintName: "chat_message_rewrites_kept_for_check",
    },
  ],
} satisfies OnlineMigrationEntry;
