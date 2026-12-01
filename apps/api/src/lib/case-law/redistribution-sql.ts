// parser-output-unchanged: the listing gate and the decision's mirrored source policy are database predicates reached through schema imports; no adapter parses or emits them.
import { type Column, type SQL, sql, type SQLWrapper } from "drizzle-orm";

import {
  type DecisionPublicationColumns,
  publishedCaseLawDecisionFor,
  publishedCaseLawDecisionIndexDefinitionPredicateSql,
  publishedCaseLawDecisionIndexPredicateSql,
} from "@/api/lib/case-law/published-decisions-sql";

// null descriptor = legacy public-record source, treated as redistributable.
export const redistributableCaseLawSourceFor = (descriptor: SQLWrapper) => sql`(
  ${descriptor} IS NULL
  OR (${descriptor} ->> 'allowsRedistribution') = 'true'
)`;

/**
 * The same predicate as raw SQL for sites that join `case_law_sources`
 * under an alias. `alias` must be a code constant.
 */
export const redistributableCaseLawSourceSqlFor = (alias: string): string => `(
  ${alias}.descriptor IS NULL
  OR (${alias}.descriptor ->> 'allowsRedistribution') = 'true'
)`;

/**
 * A decision's copy of its source's redistribution policy
 * (`case_law_decisions.source_redistribution`). A public walk's index
 * holds only `allowed` rows, so a withheld source's decisions are never
 * read to be dropped; the source join still decides what is served.
 */
export const DECISION_SOURCE_REDISTRIBUTION = {
  allowed: "allowed",
  withheld: "withheld",
} as const;
export type DecisionSourceRedistribution =
  (typeof DECISION_SOURCE_REDISTRIBUTION)[keyof typeof DECISION_SOURCE_REDISTRIBUTION];

/** The value a decision of a source with this descriptor mirrors. */
export const decisionSourceRedistributionFor = (descriptor: SQLWrapper) =>
  sql`(CASE WHEN ${redistributableCaseLawSourceFor(descriptor)} THEN ${sql.raw(`'${DECISION_SOURCE_REDISTRIBUTION.allowed}'`)} ELSE ${sql.raw(`'${DECISION_SOURCE_REDISTRIBUTION.withheld}'`)} END)`;

type ListedDecisionColumns = DecisionPublicationColumns & {
  sourceRedistribution: Column;
};

const LISTED_SOURCE_REDISTRIBUTION_SQL = `source_redistribution = '${DECISION_SOURCE_REDISTRIBUTION.allowed}'`;

/**
 * The rows a public listing walks: published, from a source the decision
 * mirrors as redistributable. A listing index carries this predicate, so a
 * withheld source's rows are never read to be dropped. The mirror follows a
 * policy change in governed batches, so a reader still joins the source's
 * own policy for what it serves; this predicate only narrows the walk.
 */
export const listedCaseLawDecisionFor = (
  decision: ListedDecisionColumns,
): SQL =>
  sql`(${publishedCaseLawDecisionFor(decision)} AND ${decision.sourceRedistribution} = ${sql.raw(`'${DECISION_SOURCE_REDISTRIBUTION.allowed}'`)})`;

/** The listing walks' indexes, which hold only rows the gate above admits. */
export const CASE_LAW_LISTED_DATE_INDEXES = {
  country: "case_law_decisions_country_date_listed_idx",
  court: "case_law_decisions_country_court_date_listed_idx",
  language: "case_law_decisions_country_language_date_listed_idx",
} as const;

/**
 * The listing's walk for a decision type: one ordered range per folded type,
 * so a kind filter reads only its own spellings' rows.
 */
export const CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX =
  "case_law_decisions_country_decision_type_date_listed_idx";

/** The listing gate, unqualified for a case-law index predicate. */
export const listedCaseLawDecisionIndexPredicateSql = (): string =>
  `(${publishedCaseLawDecisionIndexPredicateSql()} AND ${LISTED_SOURCE_REDISTRIBUTION_SQL})`;

/** PostgreSQL's normalized form used to verify the online index definition. */
export const listedCaseLawDecisionIndexDefinitionPredicateSql = (): string =>
  `(${publishedCaseLawDecisionIndexDefinitionPredicateSql().slice(1, -1)} AND ((source_redistribution)::text = '${DECISION_SOURCE_REDISTRIBUTION.allowed}'::text))`;
