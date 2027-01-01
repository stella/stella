import type { OnlineMigrationEntry } from "../online-migration-entry";
import {
  INVOICE_SETTLEMENT_CONSTRAINTS_VALIDATION,
  SETTLEMENT_ACCOUNTS_MIGRATION,
} from "../settlement-accounts-constraint-validation";

export default {
  id: "repairs-settlement-accounts-constraint-validation",
  introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  lifecycle: "pending",
  type: "repairs",
  values: [INVOICE_SETTLEMENT_CONSTRAINTS_VALIDATION],
} satisfies OnlineMigrationEntry;
