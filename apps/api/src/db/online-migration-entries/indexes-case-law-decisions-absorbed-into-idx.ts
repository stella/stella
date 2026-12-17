import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-decisions-absorbed-into-idx",
  introducedBy: "20261215095247_case_law_decisions_absorbed_into_index",
  lifecycle: "finalized",
  type: "indexes",
  // The rows absorbed into a decision: few rows carry the record.
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_absorbed_into_idx" ON public."case_law_decisions" USING btree ((("metadata" -> '_stellaAbsorbedInto' ->> 'decisionId')), "id") WHERE ("metadata" -> '_stellaAbsorbedInto' ->> 'decisionId') IS NOT NULL`,
      definitionBody:
        "ON public.case_law_decisions USING btree ((((metadata -> '_stellaAbsorbedInto'::text) ->> 'decisionId'::text)), id) WHERE (((metadata -> '_stellaAbsorbedInto'::text) ->> 'decisionId'::text) IS NOT NULL)",
      introducedBy: "20261215095247_case_law_decisions_absorbed_into_index",
      isUnique: false,
      name: "case_law_decisions_absorbed_into_idx",
      tableName: "case_law_decisions",
    },
  ],
} satisfies OnlineMigrationEntry;
