import type { OnlineMigrationEntry } from "../online-migration-entry";
import {
  INVOICE_SETTLEMENT_CONSTRAINTS,
  SETTLEMENT_ACCOUNTS_MIGRATION,
} from "../settlement-accounts-constraint-validation";

export default {
  id: "constraints-settlement-accounts-constraints",
  introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  lifecycle: "pending",
  type: "constraints",
  values: [...INVOICE_SETTLEMENT_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
