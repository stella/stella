import {
  CASE_LAW_LISTED_DATE_INDEXES,
  listedCaseLawDecisionIndexDefinitionPredicateSql,
  listedCaseLawDecisionIndexPredicateSql,
} from "@/api/lib/case-law/redistribution-sql";

import type {
  OnlineIndex,
  OnlineMigrationEntry,
} from "../online-migration-entry";

const LISTED_PREDICATE = listedCaseLawDecisionIndexPredicateSql();
const LISTED_DEFINITION = listedCaseLawDecisionIndexDefinitionPredicateSql();
const INTRODUCED_BY = "20261201031600_case_law_decision_source_redistribution";

/** One listing walk: the country, then `keys`, then the walk's sort key. */
const listedDateIndex = (
  name: string,
  keys: readonly string[],
): OnlineIndex => ({
  introducedBy: INTRODUCED_BY,
  createSql: `CREATE INDEX CONCURRENTLY "${name}" ON public."case_law_decisions" USING btree (${["country", ...keys].map((key) => `"${key}"`).join(", ")}, coalesce("decision_date", '-infinity'::date), "id") WHERE ${LISTED_PREDICATE}`,
  definitionBody: `ON public.case_law_decisions USING btree (${["country", ...keys].join(", ")}, COALESCE(decision_date, '-infinity'::date), id) WHERE ${LISTED_DEFINITION}`,
  isUnique: false,
  name,
  tableName: "case_law_decisions",
});

export default {
  id: "indexes-case-law-decisions-listed-date-idx",
  revision: 1621,
  lifecycle: "pending",
  type: "indexes",
  values: [
    listedDateIndex(CASE_LAW_LISTED_DATE_INDEXES.country, []),
    listedDateIndex(CASE_LAW_LISTED_DATE_INDEXES.court, ["court"]),
    listedDateIndex(CASE_LAW_LISTED_DATE_INDEXES.language, ["language"]),
  ],
} satisfies OnlineMigrationEntry;
