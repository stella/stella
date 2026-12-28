import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-analysis-settings-failure";

export default {
  id: "repairs-analysis-settings-failure",
  introducedBy: "20261228092500_analysis_settings_failure",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
