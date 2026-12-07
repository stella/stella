import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SELLER_PROFILE_INVOICE_LAYOUT_CONSTRAINTS } from "../seller-profile-invoice-layout-constraint-validation";

export default {
  id: "constraints-seller-profile-invoice-layout-constraints",
  revision: 1653,
  lifecycle: "finalized",
  type: "constraints",
  values: [...SELLER_PROFILE_INVOICE_LAYOUT_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
