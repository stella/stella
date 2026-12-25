import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SEARCH_REPAIR_KIND_CONSTRAINTS } from "../search-repair-kind-constraint-validation";

export default {
  id: "constraints-search-repair-kind-constraints",
  introducedBy: "20261224074653_search_repair_chat_threads",
  lifecycle: "pending",
  type: "constraints",
  values: SEARCH_REPAIR_KIND_CONSTRAINTS,
} satisfies OnlineMigrationEntry;
