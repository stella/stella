import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-desktop-edit-pdf-sessions";

export default {
  id: "repairs-desktop-edit-pdf-sessions",
  introducedBy: constraints.introducedBy,
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
