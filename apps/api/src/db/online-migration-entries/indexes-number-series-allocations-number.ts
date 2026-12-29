import type { OnlineMigrationEntry } from "../online-migration-entry";
import { NUMBER_ALLOCATION_SERIES_NUMBER_UNIQUE_INDEXES } from "../online-unique-indexes";

const INTRODUCED_BY = "20261229123204_number_allocation_indexes";

// The unique build meets no repeat: the primary key keeps a number to one row of
// an organization and document type, and no code changes a series' type.
export default {
  id: "indexes-number-series-allocations-number",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    ...NUMBER_ALLOCATION_SERIES_NUMBER_UNIQUE_INDEXES,
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "number_series_allocations_org_number_idx" ON public."number_series_allocations" USING btree ("organization_id", "document_type", "number")',
      definitionBody:
        "ON public.number_series_allocations USING btree (organization_id, document_type, number)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "number_series_allocations_org_number_idx",
      tableName: "number_series_allocations",
    },
  ],
} satisfies OnlineMigrationEntry;
