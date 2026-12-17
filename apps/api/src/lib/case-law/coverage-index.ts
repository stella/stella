import type { OnlineStepIntroduction } from "@/api/db/online-migration-connection";
import {
  publishedCaseLawDecisionIndexDefinitionPredicateSql,
  publishedCaseLawDecisionIndexPredicateSql,
} from "@/api/lib/case-law/published-decisions-sql";
import type { RequiredMigrationIndex } from "@/api/lib/db/required-migration-index";

/** Filing-year replacements rebuild the indexes the catalog records as using it. */
export const CASE_LAW_FILING_YEAR_FUNCTION_SIGNATURE =
  "public.decision_docket_filing_year(text,text)";

const CASE_LAW_COVERAGE_INDEX = {
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_source_decision_date_coverage_idx" ON public."case_law_decisions" USING btree ("source_id", "decision_date", "id") WHERE ${publishedCaseLawDecisionIndexPredicateSql()}`,
  definitionBody: `ON public.case_law_decisions USING btree (source_id, decision_date, id) WHERE ${publishedCaseLawDecisionIndexDefinitionPredicateSql()}`,
  introducedBy: "20261011005000_analysis_provider_diagnostic",
  isUnique: false,
  name: "case_law_decisions_source_decision_date_coverage_idx",
  tableName: "case_law_decisions",
} as const satisfies RequiredMigrationIndex & {
  createSql: string;
  introducedBy: OnlineStepIntroduction;
};

/** Sources without materialized facets aggregate published courts from this index alone. */
const CASE_LAW_COVERAGE_COURT_INDEX = {
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_source_court_coverage_idx" ON public."case_law_decisions" USING btree ("source_id", "court") WHERE ${publishedCaseLawDecisionIndexPredicateSql()}`,
  definitionBody: `ON public.case_law_decisions USING btree (source_id, court) WHERE ${publishedCaseLawDecisionIndexDefinitionPredicateSql()}`,
  introducedBy: { type: "code", owner: "src/lib/case-law/coverage-index.ts" },
  isUnique: false,
  name: "case_law_decisions_source_court_coverage_idx",
  tableName: "case_law_decisions",
} as const satisfies RequiredMigrationIndex & {
  createSql: string;
  introducedBy: OnlineStepIntroduction;
};

const CASE_LAW_COVERAGE_FACET_SOURCE_KIND_INDEX = {
  createSql:
    'CREATE INDEX CONCURRENTLY "case_law_browse_facet_counts_source_kind_idx" ON public."case_law_browse_facet_counts" USING btree ("source_id", "kind", "value", "total")',
  definitionBody:
    "ON public.case_law_browse_facet_counts USING btree (source_id, kind, value, total)",
  introducedBy: { type: "code", owner: "src/lib/case-law/coverage-index.ts" },
  isUnique: false,
  name: "case_law_browse_facet_counts_source_kind_idx",
  tableName: "case_law_browse_facet_counts",
} as const satisfies RequiredMigrationIndex & {
  createSql: string;
  introducedBy: OnlineStepIntroduction;
};

/** The coverage indexes in the order the online phase builds them. */
export const CASE_LAW_COVERAGE_INDEXES = [
  CASE_LAW_COVERAGE_INDEX,
  CASE_LAW_COVERAGE_COURT_INDEX,
  CASE_LAW_COVERAGE_FACET_SOURCE_KIND_INDEX,
] as const;
