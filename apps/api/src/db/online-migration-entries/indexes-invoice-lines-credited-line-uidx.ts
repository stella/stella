import type { OnlineMigrationEntry } from "../online-migration-entry";
import { INVOICE_CREDITED_LINE_UNIQUE_INDEXES } from "../online-unique-indexes";

export default {
  id: "indexes-invoice-lines-credited-line-uidx",
  revision: 1610,
  lifecycle: "pending",
  type: "indexes",
  values: [...INVOICE_CREDITED_LINE_UNIQUE_INDEXES],
} satisfies OnlineMigrationEntry;
