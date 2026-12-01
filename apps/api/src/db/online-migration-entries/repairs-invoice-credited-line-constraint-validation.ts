import { INVOICE_CREDITED_LINE_CONSTRAINT_VALIDATIONS } from "../invoice-credited-line-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-invoice-credited-line-constraint-validation",
  revision: 1611,
  lifecycle: "pending",
  type: "repairs",
  values: [...INVOICE_CREDITED_LINE_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
