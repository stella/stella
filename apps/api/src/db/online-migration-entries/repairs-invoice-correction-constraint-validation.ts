import { INVOICE_CORRECTION_CONSTRAINT_VALIDATIONS } from "../invoice-correction-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-invoice-correction-constraint-validation",
  introducedBy: "20261209053549_invoice_corrections",
  lifecycle: "pending",
  type: "repairs",
  values: [...INVOICE_CORRECTION_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
