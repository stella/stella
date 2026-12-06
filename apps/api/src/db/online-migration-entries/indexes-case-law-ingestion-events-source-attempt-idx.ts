import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-ingestion-events-source-attempt-idx",
  revision: 1639,
  lifecycle: "finalized",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "case_law_ingestion_events_source_attempt_idx" ON public."case_law_ingestion_events" USING btree ("source_id", "finished_at" DESC, "id" DESC) WHERE "status" <> \'paused\'',
      definitionBody:
        "ON public.case_law_ingestion_events USING btree (source_id, finished_at DESC, id DESC) WHERE ((status)::text <> 'paused'::text)",
      isUnique: false,
      introducedBy: "20261206070848_case_law_source_reported_total_read",
      name: "case_law_ingestion_events_source_attempt_idx",
      tableName: "case_law_ingestion_events",
    },
  ],
} satisfies OnlineMigrationEntry;
