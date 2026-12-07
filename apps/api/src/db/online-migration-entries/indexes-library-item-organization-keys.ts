import type { OnlineMigrationEntry } from "../online-migration-entry";
import { LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES } from "../online-unique-indexes";

export default {
  id: "indexes-library-item-organization-keys",
  revision: 1645,
  lifecycle: "finalized",
  type: "indexes",
  values: [...LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES],
} satisfies OnlineMigrationEntry;
