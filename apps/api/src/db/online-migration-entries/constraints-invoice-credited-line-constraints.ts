import { INVOICE_CREDITED_LINE_CONSTRAINTS } from "../invoice-credited-line-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-invoice-credited-line-constraints",
  revision: 1612,
  lifecycle: "pending",
  type: "constraints",
  values: [...INVOICE_CREDITED_LINE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
