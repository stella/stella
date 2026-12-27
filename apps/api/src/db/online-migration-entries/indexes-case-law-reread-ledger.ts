import type { OnlineMigrationEntry } from "../online-migration-entry";
import {
  EXECUTABLE_ONLINE_UNIQUE_INDEX_NAMES,
  onlineUniqueIndexDefinition,
} from "../online-unique-indexes";

export default {
  id: "indexes-case-law-reread-ledger",
  introducedBy: "20261227014205_case_law_reread_ledger",
  lifecycle: "pending",
  type: "indexes",
  values: [
    onlineUniqueIndexDefinition(
      EXECUTABLE_ONLINE_UNIQUE_INDEX_NAMES.CASE_LAW_REREAD_ITEMS_SETTLE_IDX,
    ),
    {
      createSql: `CREATE INDEX CONCURRENTLY "case_law_reread_items_lease_idx" ON public.case_law_reread_items USING btree (run_id, lease_until) WHERE (lease_until IS NOT NULL)`,
      definitionBody: `ON public.case_law_reread_items USING btree (run_id, lease_until) WHERE (lease_until IS NOT NULL)`,
      introducedBy: "20261227014205_case_law_reread_ledger",
      isUnique: false,
      name: "case_law_reread_items_lease_idx",
      tableName: "case_law_reread_items",
    },
  ],
} satisfies OnlineMigrationEntry;
