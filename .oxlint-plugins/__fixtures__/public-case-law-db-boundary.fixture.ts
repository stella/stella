// Passive regression fixture for public-case-law-db-boundary. Importing the
// public read connection puts this file inside the boundary.

// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
import { DEFAULT_SEARCH_EXCERPT } from "@stll/api-contract/search";

import {
  // expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
  caseLawSources,
  // oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: private schema import crosses the public case-law boundary
  caseLawMatterLinks,
  // Constant and type-only schema imports name no table.
  // expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
  SOURCE_TOTAL_ORIGIN,
  // expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
  type SourceTotalOrigin,
} from "@/api/db/schema";
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: namespace imports make the schema boundary unresolved
import * as caseLawSchema from "@/api/db/schema";
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
import { polarityWeightSql } from "@/api/lib/case-law/citation-score";
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
import { POLARITY } from "@/api/lib/case-law/polarity/consts";
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
import { publishedCaseLawDecisionSqlFor } from "@/api/lib/case-law/published-decisions-sql";
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
import { LIMITS } from "@/api/lib/limits";

// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: imported helper binds the base decision schema
import { helper as baseDecisionHelper } from "./case-law-base-helper.fixture";
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: imported helper reads the subject lookup view
import { helper as subjectDecisionHelper } from "./case-law-unredacted-helper.fixture";

declare const tx: {
  execute: (query: unknown) => unknown;
  query: {
    publishedCaseLawDecisions: { findMany: () => unknown };
    caseLawMatterLinks: { findMany: () => unknown };
  };
};
declare const sql: ((
  parts: TemplateStringsArray,
  ...values: unknown[]
) => unknown) & { raw: (text: string) => unknown };
declare const getRelationName: () => keyof typeof tx.query;
declare const relationFragment: unknown;
declare const dynamicSql: string;
void baseDecisionHelper;
void subjectDecisionHelper;

// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: private relation query crosses the boundary
export const privateQuery = tx.query.caseLawMatterLinks.findMany();
// oxlint-disable-next-line typescript/dot-notation, public-case-law-db-boundary/public-case-law-db-boundary -- fixture: computed query access must not cross the boundary
export const computedPrivateQuery = tx["query"].caseLawMatterLinks.findMany();
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: dynamic relation access makes the query boundary unresolved
export const dynamicQuery = tx.query[getRelationName()].findMany();
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: private table text cannot hide in a string
export const privateSqlText = "select * from user";
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- x2: fixture: private table text cannot hide in a template, and the table is no mapped relation
export const privateSqlTemplate = sql`select * from matters`;

// Relations a public-law read names must be in the relation map.
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: an unmapped relation after FROM
export const unmapped = sql`select id from case_law_ingestion_events`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: an unmapped relation after JOIN
export const unmappedJoin = sql`select 1 from case_law_sources d join case_law_ingestion_events e on true`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: quoting does not hide a relation
export const unmappedQuoted = sql`select 1 from "case_law_ingestion_events"`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: nor does its schema
export const unmappedQualified = sql`select 1 from public.case_law_ingestion_events`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: nor a quoted schema
export const unmappedQuotedQualified = sql`select 1 from "public"."case_law_ingestion_events"`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a mapped name in another schema is another relation
export const otherSchema = sql`select 1 from archive.case_law_sources`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: sql.raw strings are SQL text too
export const unmappedRaw = sql.raw("select 1 from case_law_ingestion_events");
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: and so are sql.raw templates
export const rawTpl = sql.raw(`select 1 from case_law_ingestion_events`);
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a computed relation is uninspectable
export const dynamicRelation = sql`select 1 from ${getRelationName()}`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: so is a value the file does not write as SQL
export const opaqueRelation = sql`select 1 from case_law_sources d join ${relationFragment} x on true`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a private schema table interpolated after FROM
export const privateTableRelation = sql`select 1 from ${caseLawMatterLinks}`;

// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const publicQuery = tx.query.publishedCaseLawDecisions.findMany();
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const publicSql = sql`select * from case_law_sources`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const publicQuoted = sql`select 1 from "case_law_sources"`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const publicQualified = sql`select 1 from public.case_law_sources s`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const publicTable = sql`select 1 from ${caseLawSources} d`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const cte = sql`with recent as (select 1) select * from recent`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const cteColumns = sql`with seen(id) as (select 1) select id from seen`;
// A CTE another template of the same file defines.
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const cteBody = sql`matched as (select 1)`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const cteUse = sql`with ${cteBody} select * from matched`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const lateral = sql`select 1 from case_law_sources d join lateral (select 1) x on true`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const setReturning = sql`select 1 from jsonb_array_elements('[]') e(value)`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const extracted = sql`select extract(year from d.decision_date) from case_law_sources d`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const distinctFrom = sql`select 1 where 1 is distinct from 2`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const catalog = sql`select 1 from pg_class join information_schema.tables t on true`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const quotedText = sql`select 'copied from elsewhere' -- read from elsewhere`;
// A fragment this file writes is read where it is written.
const lateralFragment = sql`lateral (select 1 from case_law_court_weights)`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const localFragment = sql`select 1 from case_law_sources d join ${lateralFragment} x on true`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const rawFragment = sql`select 1 from ${sql.raw("case_law_sources")}`;

// A fragment is read where the statement puts it, raw names included.
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a raw relation name in a local fragment
const rawRelation = sql.raw("legislation_index_jobs");
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const viaRawRelation = sql`select * from ${rawRelation}`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: an inline raw relation name
export const inlineRaw = sql`select 1 from ${sql.raw("legislation_index_jobs")}`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
const MAPPED_RELATION = "case_law_sources";
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const viaConstant = sql`select 1 from ${sql.raw(MAPPED_RELATION)}`;
// A parameter typed as a literal union is every relation it can name.
export const unionRelation = (
  relation: "case_law_sources" | "legislation_index_jobs",
) =>
  // oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: one alternative is not a mapped relation
  sql`select 1 from ${sql.raw(relation)}`;
export const mappedUnion = (
  relation: "case_law_sources" | "case_law_court_weights",
) =>
  // expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
  sql`select 1 from ${sql.raw(relation)}`;
// A public citation read outside its owner is refused, whichever alternative
// names the table.
export const citationUnion = (
  relation: "case_law_sources" | "case_law_citations",
) =>
  // oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a citation read outside its owner
  sql`select 1 from ${sql.raw(relation)}`;

// Raw text the rule cannot read is opaque executed SQL.
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a raw string of unknown content
export const opaqueRaw = sql.raw(dynamicSql);
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: concatenation with an unknown value
export const concatenated = sql.raw("select 1 where id = " + dynamicSql); // oxlint-disable-line prefer-template -- fixture: the concatenation is the case
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: an executed template string
export const executedTemplate = tx.execute(`select ${dynamicSql}`);
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: an executed string names its relations too
export const runs = tx.execute("select 1 from legislation_index_jobs");
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const executedMapped = tx.execute("select 1 from case_law_sources");
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const constantRaw = sql.raw(String(LIMITS.caseLawFacetLimit));
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const reviewedProducer = sql.raw(publishedCaseLawDecisionSqlFor("d"));

// Ordinary syntax does not hide a relation.
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: the second table of a comma join
export const commaJoin = sql`select 1 from case_law_sources, legislation_index_jobs`;
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const mappedComma = sql`select 1 from case_law_sources d, case_law_sources s`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a comment marker inside a string
export const dashesInString = sql`select '--' as m from legislation_index_jobs`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a keyword inside a quoted identifier
export const quotedKeyword = sql`select "from" from legislation_index_jobs`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a dollar quote
export const dollarQuoted = sql`select $$ from x $$ from legislation_index_jobs`;
// A CTE shadows a table only in the statement that defines it.
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const ownCte = sql`with recent_jobs as (select 1) select * from recent_jobs`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a CTE of another statement does not cover this one
export const otherStatement = sql`select * from recent_jobs`;
// A CTE may not take a schema table's name.
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- x2: fixture: the definition reads the table it shadows
export const selfRead = sql`with legislation_index_jobs as (select * from legislation_index_jobs) select * from legislation_index_jobs`;
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a CTE named like a mapped relation
export const mappedShadow = sql`with case_law_sources as (select 1) select * from case_law_sources`;

// A reviewed producer's SQL arguments are literal identifiers or columns.
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const producerColumn = sql.raw(polarityWeightSql("c.polarity"));
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a subquery handed to a producer
export const producerSubquery = sql.raw(polarityWeightSql("(select 1 from x)"));
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: an argument the rule cannot read
export const producerDynamic = sql.raw(polarityWeightSql(dynamicSql));
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const publicationLiteral = sql.raw(
  publishedCaseLawDecisionSqlFor("coverage_decisions"),
);
export const publicationDynamic = sql.raw(
  // oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a dynamic alias cannot enter the publication SQL
  publishedCaseLawDecisionSqlFor(dynamicSql),
);

// Raw text is read whole: concatenation, unions and constants.
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: a keyword split across a concatenation
export const split = sql.raw("select * fr" + "om legislation_index_jobs"); // oxlint-disable-line no-useless-concat -- fixture: the concatenation is the case
export const wholeQuery = (
  query: "select 1 from legislation_index_jobs" | "select 1",
) =>
  // oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: one alternative is a whole unmapped query
  sql.raw(query);
// oxlint-disable-next-line public-case-law-db-boundary/public-case-law-db-boundary -- fixture: an imported constant no contract covers
export const importedConstant = sql.raw(DEFAULT_SEARCH_EXCERPT);
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export const reviewedConstant = sql.raw(POLARITY.UNKNOWN);
// A literal type is not SQL text.
// expect-clean: public-case-law-db-boundary/public-case-law-db-boundary
export type OrganizationKind = "organization";

export type Fixture = [CaseLawPublicReadDb, SourceTotalOrigin];
void caseLawSources;
void caseLawMatterLinks;
void caseLawSchema;
void SOURCE_TOTAL_ORIGIN;
