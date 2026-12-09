import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-number-series-allocations-invoice-idx",
  introducedBy: "20261209085211_invoice_corrections",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "number_series_allocations_invoice_idx" ON public."number_series_allocations" USING btree ("invoice_id") WHERE "invoice_id" IS NOT NULL',
      definitionBody:
        "ON public.number_series_allocations USING btree (invoice_id) WHERE (invoice_id IS NOT NULL)",
      isUnique: false,
      introducedBy: "20261209085211_invoice_corrections",
      name: "number_series_allocations_invoice_idx",
      tableName: "number_series_allocations",
    },
  ],
} satisfies OnlineMigrationEntry;
