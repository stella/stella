import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-reconciliation-items-open-due-idx",
  introducedBy: "20261216001557_case_law_reconciliation_owed_items",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      introducedBy: { type: "code", owner: "src/db/online-migrations.ts" },
      // The due read over parked and owed items, oldest due first; a proven
      // listing writes owed rows by the thousand for one slice.
      createSql: `CREATE INDEX CONCURRENTLY "case_law_reconciliation_items_open_due_idx" ON public."case_law_reconciliation_items" USING btree ("source_id", "next_attempt_at") WHERE "status" IN ('parked', 'owed')`,
      definitionBody:
        "ON public.case_law_reconciliation_items USING btree (source_id, next_attempt_at) WHERE ((status)::text = ANY ((ARRAY['parked'::character varying, 'owed'::character varying])::text[]))",
      isUnique: false,
      name: "case_law_reconciliation_items_open_due_idx",
      tableName: "case_law_reconciliation_items",
    },
  ],
} satisfies OnlineMigrationEntry;
