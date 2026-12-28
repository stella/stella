import { LEGISLATION_WINDOW_MISSING_END_CONSTRAINTS } from "../legislation-window-missing-end-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-legislation-window-missing-end-constraints",
  introducedBy: "20261224122012_legislation_window_missing_end",
  lifecycle: "pending",
  type: "constraints",
  values: [...LEGISLATION_WINDOW_MISSING_END_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
