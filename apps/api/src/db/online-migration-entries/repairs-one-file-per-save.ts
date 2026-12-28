import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-one-file-per-save";

export default {
  id: "repairs-one-file-per-save",
  introducedBy: "20261228200000_one_file_per_save",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
