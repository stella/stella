import {
  INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT,
  INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT_VALIDATION,
} from "../invoice-payment-instruction-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-invoice-payment-instruction-constraint-validation",
  introducedBy: INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT.introducedBy,
  lifecycle: "pending",
  type: "repairs",
  values: [INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;
