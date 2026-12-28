import type { OnlineMigrationEntry } from "../online-migration-entry";
import { INVOICE_SELLER_NUMBER_UNIQUE_INDEXES } from "../online-unique-indexes";

// Needs a promoted release with `repairs-invoice-number-duplicates`: from then
// on no server issues a number twice. The repair marks the repeats before this
// build starts. A number still repeated unmarked stops the build: no invoice
// changes, the index stays INVALID, and the next run rebuilds it in place after
// the repair has read the rows again.
export default {
  id: "indexes-invoices-seller-number-uidx",
  introducedBy: "20261228060000_invoice_number_unique",
  lifecycle: "pending",
  type: "indexes",
  requiredRepair: "repairs_invoice_number_duplicates",
  values: [...INVOICE_SELLER_NUMBER_UNIQUE_INDEXES],
} satisfies OnlineMigrationEntry;
