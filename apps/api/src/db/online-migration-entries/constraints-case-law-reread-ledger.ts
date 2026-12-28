import { CASE_LAW_REREAD_LEDGER_CONSTRAINTS } from "../case-law-reread-ledger-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-reread-ledger",
  introducedBy: "20261227030606_case_law_reread_ledger",
  lifecycle: "pending",
  type: "constraints",
  values: [...CASE_LAW_REREAD_LEDGER_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
