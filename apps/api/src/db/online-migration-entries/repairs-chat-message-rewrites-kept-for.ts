import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-chat-message-rewrites-kept-for";

export default {
  id: "repairs-chat-message-rewrites-kept-for",
  introducedBy: "20261219073719_matter_derived_record_holds",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
