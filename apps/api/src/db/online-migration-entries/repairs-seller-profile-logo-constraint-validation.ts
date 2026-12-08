import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SELLER_PROFILE_LOGO_CONSTRAINT_VALIDATION } from "../seller-profile-logo-constraint-validation";

export default {
  id: "repairs-seller-profile-logo-constraint-validation",
  introducedBy: "20261208082052_seller_profile_logo",
  lifecycle: "pending",
  type: "repairs",
  values: [SELLER_PROFILE_LOGO_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;
