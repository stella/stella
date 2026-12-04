import type { IntroducedMigrationIndex } from "@/api/lib/db/migration-history";

/**
 * Withdrawn decisions by source: the per-source census of withdrawals and
 * their holds (`withdrawalHoldCensusQuery`) reads it. Few rows by design, so
 * the index stays small; it is built online like every index on the decisions
 * table.
 */
export const WITHDRAWN_DECISION_SOURCE_INDEX = {
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_withdrawn_source_idx" ON public."case_law_decisions" USING btree ("source_id", "id") WHERE "text_withdrawn_at" IS NOT NULL`,
  definitionBody:
    "ON public.case_law_decisions USING btree (source_id, id) WHERE (text_withdrawn_at IS NOT NULL)",
  introducedBy: "20261204100100_case_law_decisions_withdrawn_source_idx",
  isUnique: false,
  name: "case_law_decisions_withdrawn_source_idx",
  tableName: "case_law_decisions",
} as const satisfies IntroducedMigrationIndex & { createSql: string };
