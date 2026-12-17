import {
  publishedCaseLawDecisionIndexDefinitionPredicateSql,
  publishedCaseLawDecisionIndexPredicateSql,
} from "@/api/lib/case-law/published-decisions-sql";

const PUBLISHED_PREDICATE = publishedCaseLawDecisionIndexPredicateSql();
const PUBLISHED_DEFINITION =
  publishedCaseLawDecisionIndexDefinitionPredicateSql();

/**
 * The two indexes a sitemap month rides: the month's decisions, and the
 * language group each of them probes. Together they carry everything the
 * month's count reads, so it visits no heap page of an all-visible table.
 */
export const SITEMAP_MONTH_INDEX = {
  name: "case_law_decisions_sitemap_month_published_idx",
  introducedBy: "20261106040000_case_law_sitemap_covering_indexes",
  tableName: "case_law_decisions",
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_sitemap_month_published_idx" ON public."case_law_decisions" USING btree ("country", "decision_date", "source_id", "updated_at", "id", "language_group_key", "language") WHERE ${PUBLISHED_PREDICATE}`,
  definitionBody: `ON public.case_law_decisions USING btree (country, decision_date, source_id, updated_at, id, language_group_key, language) WHERE ${PUBLISHED_DEFINITION}`,
  isUnique: false,
} as const;

/**
 * The month's decisions for a count that reads the typed `published` column
 * and dates a decision by its content. It holds `content_changed_at` itself:
 * an index-only scan needs the column, so an index on an expression over it
 * would send every row of the month to the heap. Unlike `updated_at`, the
 * column is not stamped by every write, so a write that changes no indexed
 * column stays heap-only.
 */
export const SITEMAP_CONTENT_MONTH_INDEX = {
  name: "case_law_decisions_sitemap_content_month_published_flag_idx",
  introducedBy: "20261217111140_case_law_sitemap_content_month_index",
  tableName: "case_law_decisions",
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_sitemap_content_month_published_flag_idx" ON public."case_law_decisions" USING btree ("country", "decision_date", "source_id", "content_changed_at", "id", "language_group_key", "language") WHERE "published"`,
  definitionBody:
    "ON public.case_law_decisions USING btree (country, decision_date, source_id, content_changed_at, id, language_group_key, language) WHERE published",
  isUnique: false,
} as const;

export const SITEMAP_LANGUAGE_GROUP_INDEX = {
  name: "case_law_decisions_language_group_published_idx",
  introducedBy: "20261106040000_case_law_sitemap_covering_indexes",
  tableName: "case_law_decisions",
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_language_group_published_idx" ON public."case_law_decisions" USING btree ("country", "language_group_key", "id", "language", "source_id") WHERE ${PUBLISHED_PREDICATE}`,
  definitionBody: `ON public.case_law_decisions USING btree (country, language_group_key, id, language, source_id) WHERE ${PUBLISHED_DEFINITION}`,
  isUnique: false,
} as const;

/**
 * The index a sitemap file's range is read from: the date index the browse
 * walk also reads, whose key (date, then id) a split month's ranges are cut
 * on.
 */
export const SITEMAP_RANGE_INDEX = {
  name: "case_law_decisions_country_date_published_idx",
  introducedBy: "20261010212100_case_law_publication_filter",
  tableName: "case_law_decisions",
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_country_date_published_idx" ON public."case_law_decisions" USING btree ("country", coalesce("decision_date", '-infinity'::date), "id") WHERE ${PUBLISHED_PREDICATE}`,
  definitionBody: `ON public.case_law_decisions USING btree (country, COALESCE(decision_date, '-infinity'::date), id) WHERE ${PUBLISHED_DEFINITION}`,
  isUnique: false,
} as const;
