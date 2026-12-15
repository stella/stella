import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SYSTEM_AUDIT_CHANGED_IDS_CONSTRAINTS } from "../system-audit-changed-ids-constraint-validation";

export default {
  id: "constraints-system-audit-changed-ids-constraints",
  introducedBy: "20261215121900_system_audit_run_changed_ids",
  lifecycle: "pending",
  type: "constraints",
  values: [...SYSTEM_AUDIT_CHANGED_IDS_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
