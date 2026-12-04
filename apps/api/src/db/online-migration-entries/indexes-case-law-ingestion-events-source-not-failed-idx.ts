import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-ingestion-events-source-not-failed-idx",
  revision: 1631,
  lifecycle: "finalized",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "case_law_ingestion_events_source_not_failed_idx" ON public."case_law_ingestion_events" USING btree ("source_id", "finished_at" DESC, "id" DESC) WHERE "status" <> \'failed\'',
      definitionBody:
        "ON public.case_law_ingestion_events USING btree (source_id, finished_at DESC, id DESC) WHERE ((status)::text <> 'failed'::text)",
      isUnique: false,
      introducedBy: "20261204032000_case_law_source_reported_total_read",
      name: "case_law_ingestion_events_source_not_failed_idx",
      tableName: "case_law_ingestion_events",
    },
  ],
} satisfies OnlineMigrationEntry;
