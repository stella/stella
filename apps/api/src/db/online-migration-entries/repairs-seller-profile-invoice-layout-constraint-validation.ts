import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SELLER_PROFILE_INVOICE_LAYOUT_CONSTRAINT_VALIDATION } from "../seller-profile-invoice-layout-constraint-validation";

export default {
  id: "repairs-seller-profile-invoice-layout-constraint-validation",
  revision: 1654,
  lifecycle: "finalized",
  type: "repairs",
  values: [SELLER_PROFILE_INVOICE_LAYOUT_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;
