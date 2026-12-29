import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-kept-edit-drafts";

export default {
  id: "repairs-kept-edit-drafts",
  introducedBy: "20261229114243_kept_edit_drafts",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
