import { INVOICE_NUMBER_DUPLICATE_REPAIR } from "@/api/lib/billing/invoice-number-duplicates";

import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-invoice-number-duplicates",
  introducedBy: "20261228030000_invoice_number_per_seller",
  lifecycle: "pending",
  type: "repairs",
  values: [INVOICE_NUMBER_DUPLICATE_REPAIR],
} satisfies OnlineMigrationEntry;
