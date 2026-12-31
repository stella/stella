import { LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINTS } from "../legislation-applicability-and-taken-down-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-legislation-applicability-and-taken-down-constraints",
  introducedBy: "20270101123500_legislation_applicability_and_taken_down",
  lifecycle: "pending",
  type: "constraints",
  values: [...LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
