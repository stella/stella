import { CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX } from "@/api/lib/case-law/decision-type-index";
import {
  listedCaseLawDecisionIndexDefinitionPredicateSql,
  listedCaseLawDecisionIndexPredicateSql,
} from "@/api/lib/case-law/redistribution-sql";

import type { OnlineMigrationEntry } from "../online-migration-entry";

const LISTED_PREDICATE = listedCaseLawDecisionIndexPredicateSql();
const LISTED_DEFINITION = listedCaseLawDecisionIndexDefinitionPredicateSql();

/** The listing's decision type walk: country, folded type, then the walk's sort key. */
export default {
  id: "indexes-case-law-decisions-decision-type-listed-idx",
  revision: 1629,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      introducedBy: "20261202030800_case_law_decision_type_listed_index",
      createSql: `CREATE INDEX CONCURRENTLY "${CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX}" ON public."case_law_decisions" USING btree ("country", lower("decision_type"), coalesce("decision_date", '-infinity'::date), "id") WHERE ${LISTED_PREDICATE}`,
      definitionBody: `ON public.case_law_decisions USING btree (country, lower((decision_type)::text), COALESCE(decision_date, '-infinity'::date), id) WHERE ${LISTED_DEFINITION}`,
      isUnique: false,
      name: CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX,
      tableName: "case_law_decisions",
    },
  ],
} satisfies OnlineMigrationEntry;
