import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-chat-queued-messages-computer-wait";

export default {
  id: "repairs-chat-queued-messages-computer-wait",
  introducedBy: "20261225154253_chat_queued_message_computer_wait",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
