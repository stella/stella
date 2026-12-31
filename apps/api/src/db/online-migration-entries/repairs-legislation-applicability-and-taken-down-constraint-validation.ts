import { LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINT_VALIDATIONS } from "../legislation-applicability-and-taken-down-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-legislation-applicability-and-taken-down-constraint-validation",
  introducedBy: "20270101123500_legislation_applicability_and_taken_down",
  lifecycle: "pending",
  type: "repairs",
  values: [...LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
