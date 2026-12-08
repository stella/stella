import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SELLER_PROFILE_LOGO_CONSTRAINTS } from "../seller-profile-logo-constraint-validation";

export default {
  id: "constraints-seller-profile-logo-constraints",
  introducedBy: "20261208082052_seller_profile_logo",
  lifecycle: "pending",
  type: "constraints",
  values: [...SELLER_PROFILE_LOGO_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
