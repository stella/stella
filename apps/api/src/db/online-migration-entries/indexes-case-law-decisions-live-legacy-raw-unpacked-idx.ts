import {
  CASE_LAW_LIVE_LEGACY_RAW_INDEX,
  LIVE_LEGACY_RAW_INDEX_PREDICATE_SQL,
} from "@/api/lib/legal-search/case-law-legacy-reference-sql";

import type { OnlineMigrationEntry } from "../online-migration-entry";

/** A source's live legacy raw pointers, without the packed ones. */
export default {
  id: "indexes-case-law-decisions-live-legacy-raw-unpacked-idx",
  introducedBy: "20261211113855_case_law_live_legacy_raw_unpacked_index",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      introducedBy: "20261211113855_case_law_live_legacy_raw_unpacked_index",
      createSql: `CREATE INDEX CONCURRENTLY "${CASE_LAW_LIVE_LEGACY_RAW_INDEX}" ON public."case_law_decisions" USING btree ("source_id", "id") WHERE ${LIVE_LEGACY_RAW_INDEX_PREDICATE_SQL}`,
      definitionBody:
        "ON public.case_law_decisions USING btree (source_id, id) WHERE ((redacted_at IS NULL) AND (source_raw_s3_key IS NOT NULL) AND ((source_raw_s3_key)::text !~~ (((('case-law/raw/'::text || (source_id)::text) || '/documents/'::text) || (id)::text) || '/%'::text)) AND (NOT starts_with((source_raw_s3_key)::text, 'pack:'::text)))",
      isUnique: false,
      name: CASE_LAW_LIVE_LEGACY_RAW_INDEX,
      tableName: "case_law_decisions",
    },
  ],
} satisfies OnlineMigrationEntry;
