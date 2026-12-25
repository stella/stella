import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-chat-queued-messages-computer-wait",
  introducedBy: "20261225221627_chat_queued_message_computer_wait",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "chat_queued_messages",
      constraintName: "chat_queued_messages_computer_wait_check",
    },
  ],
} satisfies OnlineMigrationEntry;
