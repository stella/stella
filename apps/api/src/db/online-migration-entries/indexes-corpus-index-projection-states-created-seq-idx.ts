import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-corpus-index-projection-states-created-seq-idx",
  revision: 1616,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      name: "corpus_index_projection_states_created_seq_idx",
      introducedBy: "20261129150000_corpus_projection_state_insert_order",
      tableName: "corpus_index_projection_states",
      isUnique: false,
      createSql:
        'CREATE INDEX CONCURRENTLY "corpus_index_projection_states_created_seq_idx" ON public.corpus_index_projection_states (family, generation, created_seq, entity_id) WHERE (created_seq IS NOT NULL)',
      definitionBody:
        "ON public.corpus_index_projection_states USING btree (family, generation, created_seq, entity_id) WHERE (created_seq IS NOT NULL)",
    },
  ],
} satisfies OnlineMigrationEntry;
