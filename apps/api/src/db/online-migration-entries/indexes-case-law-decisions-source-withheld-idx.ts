import type { OnlineMigrationEntry } from "../online-migration-entry";

/** A settled source's withheld decisions, for the redistribution invariant. */
export default {
  id: "indexes-case-law-decisions-source-withheld-idx",
  revision: 1628,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      introducedBy:
        "20261201223000_case_law_decision_source_redistribution_grant",
      createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_source_withheld_idx" ON public."case_law_decisions" USING btree ("source_id", "id") WHERE "source_redistribution" = 'withheld'`,
      definitionBody:
        "ON public.case_law_decisions USING btree (source_id, id) WHERE ((source_redistribution)::text = 'withheld'::text)",
      isUnique: false,
      name: "case_law_decisions_source_withheld_idx",
      tableName: "case_law_decisions",
    },
  ],
} satisfies OnlineMigrationEntry;
