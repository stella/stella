import { INVOICE_CORRECTION_CONSTRAINTS } from "../invoice-correction-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-invoice-correction-constraints",
  introducedBy: "20261208144009_invoice_corrections",
  lifecycle: "pending",
  type: "constraints",
  values: [...INVOICE_CORRECTION_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
