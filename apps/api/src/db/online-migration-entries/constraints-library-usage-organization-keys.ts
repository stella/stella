import { LIBRARY_USAGE_ORGANIZATION_KEY_CONSTRAINTS } from "../library-usage-org-keys";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-library-usage-organization-keys",
  revision: 1647,
  lifecycle: "pending",
  type: "constraints",
  values: [...LIBRARY_USAGE_ORGANIZATION_KEY_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
