import { LEGISLATION_WINDOW_MISSING_END_CONSTRAINT_VALIDATIONS } from "../legislation-window-missing-end-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-legislation-window-missing-end-constraint-validation",
  introducedBy: "20261224122012_legislation_window_missing_end",
  lifecycle: "pending",
  type: "repairs",
  values: [...LEGISLATION_WINDOW_MISSING_END_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
