import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-chat-queue-holds-expiry";

export default {
  id: "repairs-chat-queue-holds-expiry",
  introducedBy: "20261225064354_chat_queue_hold_expiry",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
