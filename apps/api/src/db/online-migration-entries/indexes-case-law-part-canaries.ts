import type { OnlineMigrationEntry } from "../online-migration-entry";

const indexForPart = (part: "notice" | "formex") => {
  const name = `case_law_decisions_${part}_canary_idx`;
  return {
    introducedBy: "20261205230000_case_law_part_canary_indexes",
    createSql: `CREATE INDEX CONCURRENTLY "${name}" ON public."case_law_decisions" USING btree ("source_id", "created_at", "id") WHERE "source_raw_part_presence" ->> '${part}' = 'present'`,
    definitionBody: `ON public.case_law_decisions USING btree (source_id, created_at, id) WHERE ((source_raw_part_presence ->> '${part}'::text) = 'present'::text)`,
    isUnique: false,
    name,
    tableName: "case_law_decisions",
  };
};

export default {
  id: "indexes-case-law-part-canaries",
  revision: 1638,
  lifecycle: "pending",
  type: "indexes",
  values: [
    indexForPart("notice"),
    indexForPart("formex"),
    {
      introducedBy: "20261206000500_case_law_part_hold_waiters",
      createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_unknown_canary_idx" ON public."case_law_decisions" USING btree ("source_id", "created_at", "id") WHERE "source_raw_part_presence" IS NULL AND "fulltext" IS NOT NULL AND "redacted_at" IS NULL`,
      definitionBody:
        "ON public.case_law_decisions USING btree (source_id, created_at, id) WHERE ((source_raw_part_presence IS NULL) AND (fulltext IS NOT NULL) AND (redacted_at IS NULL))",
      isUnique: false,
      name: "case_law_decisions_unknown_canary_idx",
      tableName: "case_law_decisions",
    },
  ],
} satisfies OnlineMigrationEntry;
