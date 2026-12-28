import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261228000500_clause_autosave_history";

// Deleting a user must find attributed rows even before any writers
// populate the new references.
export default {
  id: "indexes-clause-body-authors",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "clauses_body_updated_by_idx" ON public."clauses" USING btree ("body_updated_by") WHERE "body_updated_by" IS NOT NULL',
      definitionBody:
        "ON public.clauses USING btree (body_updated_by) WHERE (body_updated_by IS NOT NULL)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "clauses_body_updated_by_idx",
      tableName: "clauses",
    },
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "clause_versions_body_updated_by_idx" ON public."clause_versions" USING btree ("body_updated_by") WHERE "body_updated_by" IS NOT NULL',
      definitionBody:
        "ON public.clause_versions USING btree (body_updated_by) WHERE (body_updated_by IS NOT NULL)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "clause_versions_body_updated_by_idx",
      tableName: "clause_versions",
    },
  ],
} satisfies OnlineMigrationEntry;
