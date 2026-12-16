import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SYSTEM_AUDIT_CHANGED_IDS_CONSTRAINT_VALIDATIONS } from "../system-audit-changed-ids-constraint-validation";

export default {
  id: "repairs-system-audit-changed-ids-constraint-validation",
  introducedBy: "20261216113423_system_audit_run_changed_ids",
  lifecycle: "pending",
  type: "repairs",
  values: [...SYSTEM_AUDIT_CHANGED_IDS_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
