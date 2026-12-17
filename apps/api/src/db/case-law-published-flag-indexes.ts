import { caseNumberMatchKeyDdl } from "@/api/lib/case-law/case-number-match-key";

/**
 * The public reads' indexes, partial on the typed `published` column. Each
 * has the keys of the index built on the publication rule over `metadata`
 * that serves the same read today. PostgreSQL uses a partial index only where
 * the read's own condition implies its predicate, so the reads move to these
 * when the published view selects on `published`; the `published-flag` query
 * plan contracts plan them that way.
 */
const INTRODUCED_BY = "20261217121610_case_law_published_flag_indexes";

type PublishedFlagIndex = {
  name: string;
  /** Key columns and expressions, as the build states them. */
  keys: string;
  /** The same keys, as PostgreSQL prints them. */
  definitionKeys: string;
  /** A condition beside `published`, as the build and PostgreSQL state it. */
  condition?: { build: string; definition: string };
};

const publishedFlagIndex = <const TName extends string>({
  name,
  keys,
  definitionKeys,
  condition,
}: PublishedFlagIndex & { name: TName }) => ({
  createSql: `CREATE INDEX CONCURRENTLY "${name}" ON public."case_law_decisions" USING btree (${keys}) WHERE ${condition === undefined ? "" : `${condition.build} AND `}"published"`,
  definitionBody: `ON public.case_law_decisions USING btree (${definitionKeys}) WHERE ${condition === undefined ? "published" : `((${condition.definition}) AND published)`}`,
  introducedBy: INTRODUCED_BY,
  isUnique: false,
  name,
  tableName: "case_law_decisions",
});

const DATE_KEY = `coalesce("decision_date", '-infinity'::date)`;
const DATE_KEY_DEFINITION = "COALESCE(decision_date, '-infinity'::date)";
const MATCH_KEY = caseNumberMatchKeyDdl('"citation_key"');
const MATCH_KEY_DEFINITION = String.raw`regexp_replace((citation_key)::text, '/(?:19|20)([0-9]{2})(-[0-9]+)?$'::text, '/\1\2'::text)`;

export const CASE_LAW_PUBLISHED_FLAG_INDEXES = {
  /** A search page's candidates, read by id without the heap. */
  searchCandidate: publishedFlagIndex({
    name: "case_law_decisions_search_candidate_published_flag_idx",
    keys: `"id", "country", "source_id", "court", "decision_date", "decision_type", "language", "citation_authority", "language_group_key"`,
    definitionKeys:
      "id, country, source_id, court, decision_date, decision_type, language, citation_authority, language_group_key",
  }),
  /** The language versions of one ruling. */
  languageGroup: publishedFlagIndex({
    name: "case_law_decisions_language_group_published_flag_idx",
    keys: `"country", "language_group_key", "id", "language", "source_id"`,
    definitionKeys: "country, language_group_key, id, language, source_id",
  }),
  /** One court by date: its calendar, and the walk over court names. */
  countryCourtDate: publishedFlagIndex({
    name: "case_law_decisions_country_court_date_published_flag_idx",
    keys: `"country", "court", ${DATE_KEY}, "id"`,
    definitionKeys: `country, court, ${DATE_KEY_DEFINITION}, id`,
  }),
  /** One country by date: a sitemap file, a provision's newest citations. */
  countryDate: publishedFlagIndex({
    name: "case_law_decisions_country_date_published_flag_idx",
    keys: `"country", ${DATE_KEY}, "id"`,
    definitionKeys: `country, ${DATE_KEY_DEFINITION}, id`,
  }),
  /**
   * Whether a country holds a language: the probe reads the source of a
   * matching decision and nothing else, so it never visits the heap.
   */
  countryLanguageSource: publishedFlagIndex({
    name: "case_law_decisions_country_language_source_published_flag_idx",
    keys: `"country", "language", "source_id"`,
    definitionKeys: "country, language, source_id",
  }),
  /** A decision by its case number. */
  citationMatchKey: publishedFlagIndex({
    name: "case_law_decisions_citation_match_key_published_flag_idx",
    keys: `(${MATCH_KEY}), "country", "decision_date", "id"`,
    definitionKeys: `${MATCH_KEY_DEFINITION}, country, decision_date, id`,
    condition: {
      build: `"citation_key" IS NOT NULL`,
      definition: "citation_key IS NOT NULL",
    },
  }),
  /** One source's arrivals in a time window. */
  sourceArrivals: publishedFlagIndex({
    name: "case_law_decisions_source_arrivals_published_flag_idx",
    keys: `"source_id", "created_at"`,
    definitionKeys: "source_id, created_at",
  }),
} as const;
