import { CASE_LAW_REREAD_LEDGER_CONSTRAINT_VALIDATIONS } from "../case-law-reread-ledger-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-case-law-reread-ledger-constraint-validations",
  introducedBy: "20261227014205_case_law_reread_ledger",
  lifecycle: "pending",
  type: "repairs",
  values: [...CASE_LAW_REREAD_LEDGER_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
