import { LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS } from "../library-usage-org-keys";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-library-usage-organization-keys",
  revision: 1648,
  lifecycle: "pending",
  type: "repairs",
  values: [...LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS],
} satisfies OnlineMigrationEntry;
