import { NUMBER_ALLOCATION_OWNER_BACKFILL } from "@/api/lib/billing/number-allocation-owner-backfill";

import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-number-allocation-owner-backfill",
  introducedBy: "20261208212132_invoice_corrections",
  lifecycle: "pending",
  type: "repairs",
  values: [NUMBER_ALLOCATION_OWNER_BACKFILL],
} satisfies OnlineMigrationEntry;
