import { INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT } from "../invoice-payment-instruction-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-invoice-payment-instruction-constraint",
  introducedBy: INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT.introducedBy,
  lifecycle: "pending",
  type: "constraints",
  values: [INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT],
} satisfies OnlineMigrationEntry;
