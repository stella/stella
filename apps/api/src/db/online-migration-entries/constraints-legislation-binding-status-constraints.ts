import { LEGISLATION_BINDING_STATUS_CONSTRAINT } from "../legislation-binding-status-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-legislation-binding-status-constraints",
  introducedBy: "20261222105000_legislation_binding_status",
  lifecycle: "pending",
  type: "constraints",
  values: [LEGISLATION_BINDING_STATUS_CONSTRAINT],
} satisfies OnlineMigrationEntry;
