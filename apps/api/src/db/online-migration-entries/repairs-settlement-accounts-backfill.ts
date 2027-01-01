import {
  ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL,
  SELLER_SETTLEMENT_ACCOUNTS_BACKFILL,
} from "@/api/lib/billing/settlement-account-backfill";

import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SETTLEMENT_ACCOUNTS_MIGRATION } from "../settlement-accounts-constraint-validation";

export default {
  id: "repairs-settlement-accounts-backfill",
  introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  lifecycle: "pending",
  type: "repairs",
  values: [
    SELLER_SETTLEMENT_ACCOUNTS_BACKFILL,
    ISSUED_INVOICE_SETTLEMENT_SNAPSHOT_BACKFILL,
  ],
} satisfies OnlineMigrationEntry;
