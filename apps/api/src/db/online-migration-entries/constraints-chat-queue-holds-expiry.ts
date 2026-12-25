import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-chat-queue-holds-expiry",
  introducedBy: "20261225081418_chat_queue_hold_expiry",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "chat_queue_holds",
      constraintName: "chat_queue_holds_expiry_check",
    },
  ],
} satisfies OnlineMigrationEntry;
