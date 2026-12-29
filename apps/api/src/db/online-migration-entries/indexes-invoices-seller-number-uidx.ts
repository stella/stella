import type { OnlineMigrationEntry } from "../online-migration-entry";
import { INVOICE_SELLER_NUMBER_UNIQUE_INDEXES } from "../online-unique-indexes";

// Needs a promoted release with `repairs-invoice-number-duplicates`: from then
// on no server issues a number twice. The repair marks the repeats before this
// build starts. A number still repeated unmarked stops the build: no invoice
// changes and the index stays INVALID. PostgreSQL does not apply it to writes
// when the repeat was stored before the build; after one stored during the
// first scan it does, and can refuse a later change of the repeat that keeps
// its number. The next run rebuilds the index in place after the repair has
// read the rows again.
export default {
  id: "indexes-invoices-seller-number-uidx",
  introducedBy: "20261229025040_invoice_number_unique",
  lifecycle: "pending",
  type: "indexes",
  requiredRepair: "repairs_invoice_number_duplicates",
  values: [...INVOICE_SELLER_NUMBER_UNIQUE_INDEXES],
} satisfies OnlineMigrationEntry;
