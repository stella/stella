import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SELLER_PROFILE_LOGO_CONSTRAINTS } from "../seller-profile-logo-constraint-validation";

export default {
  id: "constraints-seller-profile-logo-constraints",
  revision: 1656,
  lifecycle: "pending",
  type: "constraints",
  values: [...SELLER_PROFILE_LOGO_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
