import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-ingestion-events-source-completed-idx",
  revision: 1631,
  lifecycle: "finalized",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "case_law_ingestion_events_source_completed_idx" ON public."case_law_ingestion_events" USING btree ("source_id", "finished_at" DESC, "id" DESC) WHERE "status" = \'completed\'',
      definitionBody:
        "ON public.case_law_ingestion_events USING btree (source_id, finished_at DESC, id DESC) WHERE ((status)::text = 'completed'::text)",
      isUnique: false,
      introducedBy: "20261205072600_case_law_source_reported_total_read",
      name: "case_law_ingestion_events_source_completed_idx",
      tableName: "case_law_ingestion_events",
    },
  ],
} satisfies OnlineMigrationEntry;
