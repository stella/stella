import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SEARCH_REPAIR_KIND_CONSTRAINT_VALIDATIONS } from "../search-repair-kind-constraint-validation";

export default {
  id: "repairs-search-repair-kind-constraint-validations",
  introducedBy: "20261224074653_search_repair_chat_threads",
  lifecycle: "pending",
  type: "repairs",
  values: SEARCH_REPAIR_KIND_CONSTRAINT_VALIDATIONS,
} satisfies OnlineMigrationEntry;
