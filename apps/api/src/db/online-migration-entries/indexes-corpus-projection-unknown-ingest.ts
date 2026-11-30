import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261130160000_corpus_projection_ingest_withdrawal";

export default {
  id: "indexes-corpus-projection-unknown-ingest",
  revision: 1617,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      name: "corpus_index_projection_intents_unknown_ingest_idx",
      introducedBy: INTRODUCED_BY,
      tableName: "corpus_index_projection_intents",
      isUnique: false,
      createSql: `CREATE INDEX CONCURRENTLY "corpus_index_projection_intents_unknown_ingest_idx" ON public.corpus_index_projection_intents (family, generation, index_id, append_publish_barrier_at, cleanup_not_before, id) WHERE status = 'cleanup_pending' AND append_delivery = 'ingest_api' AND append_committed_at IS NULL AND cleanup_attempts = 0`,
      definitionBody: `ON public.corpus_index_projection_intents USING btree (family, generation, index_id, append_publish_barrier_at, cleanup_not_before, id) WHERE ((status = 'cleanup_pending'::text) AND (append_delivery = 'ingest_api'::text) AND (append_committed_at IS NULL) AND (cleanup_attempts = 0))`,
    },
  ],
} satisfies OnlineMigrationEntry;
