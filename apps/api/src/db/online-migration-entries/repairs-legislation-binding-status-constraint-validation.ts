import { LEGISLATION_BINDING_STATUS_CONSTRAINT_VALIDATION } from "../legislation-binding-status-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-legislation-binding-status-constraint-validation",
  introducedBy: "20261222105000_legislation_binding_status",
  lifecycle: "pending",
  type: "repairs",
  values: [LEGISLATION_BINDING_STATUS_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;
