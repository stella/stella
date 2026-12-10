import type { OnlineMigrationEntry } from "../online-migration-entry";
import { INVOICE_CORRECTION_UNIQUE_INDEXES } from "../online-unique-indexes";

export default {
  id: "indexes-invoices-corrects-invoice-idx",
  introducedBy: "20261210184104_invoice_corrections",
  lifecycle: "pending",
  type: "indexes",
  values: [...INVOICE_CORRECTION_UNIQUE_INDEXES],
} satisfies OnlineMigrationEntry;
