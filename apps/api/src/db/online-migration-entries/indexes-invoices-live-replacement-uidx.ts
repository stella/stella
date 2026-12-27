import type { OnlineMigrationEntry } from "../online-migration-entry";
import { INVOICE_LIVE_REPLACEMENT_UNIQUE_INDEXES } from "../online-unique-indexes";

export default {
  id: "indexes-invoices-live-replacement-uidx",
  introducedBy: "20261227175921_invoice_live_replacement_index",
  lifecycle: "pending",
  type: "indexes",
  values: [...INVOICE_LIVE_REPLACEMENT_UNIQUE_INDEXES],
} satisfies OnlineMigrationEntry;
