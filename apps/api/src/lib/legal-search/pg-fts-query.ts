import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { readCorpusFreeText } from "@/api/lib/legal-search/corpus-query";
import type { FtsSearchConfig } from "@/api/lib/legal-search/fts-config";
import { buildPlainSearchTsQuery } from "@/api/lib/search/query";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

type PgFtsSearchSqlRefs = {
  language: SQL;
  regconfig: SQL;
  vector: SQL;
};

type PgFtsSearchSql = {
  coverage: SQL;
  /**
   * Per distinct query term, in the query's order, whether the row's vector
   * holds it: a `boolean[]` the caller reads matched and missing words from.
   */
  termMatches: SQL;
  /** Index of the reading whose words termMatches describes. */
  readingIndex: SQL;
  headlineQuery: SQL;
  predicate: SQL;
  rank: SQL;
};

type BuildPgFtsSearchSqlArgs = {
  match?: "all" | "any";
  configs: readonly FtsSearchConfig[];
  query: string;
  refs: PgFtsSearchSqlRefs;
};

export const buildPgFtsSearchSql = ({
  configs,
  match = "all",
  query,
  refs,
}: BuildPgFtsSearchSqlArgs): PgFtsSearchSql => {
  const knownLanguages = [
    ...new Set(configs.flatMap((config) => config.languages)),
  ];

  const { readings } = readCorpusFreeText(query);
  const branches = configs.flatMap((config) => {
    const options = {
      regconfig: sql`${config.regconfig}::regconfig`,
      useUnaccent: config.useUnaccent,
    };
    const predicates = new Map<string, SQL>();
    const candidates = readings.map(({ tokens, folded }) => {
      const termQueries = [...new Set(tokens.map(({ value }) => value))].map(
        (term) => {
          const predicate =
            predicates.get(term) ?? buildPlainSearchTsQuery(term, options);
          predicates.set(term, predicate);
          return predicate;
        },
      );
      const held = termQueries.map((term) => sql`(${refs.vector} @@ ${term})`);
      return {
        predicate: buildPlainSearchTsQuery(folded, options),
        coverage:
          held.length === 0
            ? sql`0`
            : sql`(${sql.join(
                held.map((hit) => sql`CASE WHEN ${hit} THEN 1 ELSE 0 END`),
                sql` + `,
              )})`,
        termMatches: sql`ARRAY[${sql.join(held, sql`, `)}]::boolean[]`,
      };
    });
    const last = candidates.at(-1) ?? panic("Missing primary search reading");
    const clauses =
      match === "any" && predicates.size > 0
        ? [...predicates.values()]
        : candidates.map((candidate) => candidate.predicate);
    const tsQuery =
      clauses.length === 1
        ? clauses[0]
        : sql`(${sql.join(clauses, sql` || `)})`;
    const coverage =
      candidates.length === 1
        ? last.coverage
        : sql`greatest(${sql.join(
            candidates.map((candidate) => candidate.coverage),
            sql`, `,
          )})`;
    // A row reports one complete reading. Break ties in the same order as
    // the predicate, before considering the next spelling.
    const selectReading = (
      value: (candidate: typeof last, index: number) => SQL,
    ) =>
      sqlCaseFragment({
        branches: candidates.slice(0, -1).map((candidate, index) => {
          const matches =
            match === "any"
              ? sql`${candidate.coverage} = ${coverage}`
              : sql`${refs.vector} @@ ${candidate.predicate}`;
          return sql`WHEN ${matches} THEN ${value(candidate, index)}`;
        }),
        fallback: value(last, candidates.length - 1),
      });
    const readingIndex = selectReading((_, index) => sql`${index}::int`);
    const termMatches = selectReading((candidate) => candidate.termMatches);
    return [
      {
        condition: buildConfigCondition(config, knownLanguages, refs),
        tsQuery,
        coverage,
        termMatches,
        readingIndex,
      },
      {
        condition: buildStoredRegconfigCompatibilityCondition(config, refs),
        tsQuery,
        coverage,
        termMatches,
        readingIndex,
      },
    ];
  });

  const fallbackQuery = buildPlainSearchTsQuery("", {});

  return {
    coverage: sql`(${sqlCaseFragment({
      branches: branches.map(
        ({ condition, coverage }) => sql`WHEN ${condition} THEN ${coverage}`,
      ),
      fallback: sql`0`,
    })})`,
    termMatches: sql`(${sqlCaseFragment({
      branches: branches.map(
        ({ condition, termMatches }) =>
          sql`WHEN ${condition} THEN ${termMatches}`,
      ),
      fallback: sql`ARRAY[]::boolean[]`,
    })})`,
    readingIndex:
      readings.length === 1
        ? sql`0`
        : sql`(${sqlCaseFragment({
            branches: branches.map(
              ({ condition, readingIndex }) =>
                sql`WHEN ${condition} THEN ${readingIndex}`,
            ),
            fallback: sql`0`,
          })})`,
    headlineQuery: sql`(${sqlCaseFragment({
      branches: branches.map(
        ({ condition, tsQuery }) => sql`WHEN ${condition} THEN ${tsQuery}`,
      ),
      fallback: fallbackQuery,
    })})`,
    predicate: sql`(${sql.join(
      branches.map(
        ({ condition, tsQuery }) =>
          sql`(${condition} AND ${refs.vector} @@ ${tsQuery})`,
      ),
      sql` OR `,
    )})`,
    rank: sql`(${sqlCaseFragment({
      branches: branches.map(
        ({ condition, tsQuery }) =>
          sql`WHEN ${condition} THEN ts_rank(${refs.vector}, ${tsQuery})::float8`,
      ),
      fallback: sql`0::float8`,
    })})`,
  };
};

const buildStoredRegconfigCompatibilityCondition = (
  config: FtsSearchConfig,
  refs: PgFtsSearchSqlRefs,
): SQL => {
  if (config.languages.length === 0) {
    return sql`false`;
  }

  return sql`${refs.regconfig} = ${config.regconfig} AND (${refs.language} IS NULL OR ${refs.language} NOT IN (${sql.join(
    config.languages.map((language) => sql`${language}`),
    sql`, `,
  )}))`;
};

const buildConfigCondition = (
  config: FtsSearchConfig,
  knownLanguages: readonly string[],
  refs: PgFtsSearchSqlRefs,
): SQL => {
  const languageMatches = config.languages.length
    ? sql`${refs.language} IN (${sql.join(
        config.languages.map((language) => sql`${language}`),
        sql`, `,
      )})`
    : sql`false`;

  const defaultMatches = config.includeDefault
    ? buildDefaultLanguageCondition(knownLanguages, refs.language)
    : sql`false`;

  return sql`${refs.regconfig} = ${config.regconfig} AND (${languageMatches} OR ${defaultMatches})`;
};

const buildDefaultLanguageCondition = (
  knownLanguages: readonly string[],
  language: SQL,
): SQL => {
  if (knownLanguages.length === 0) {
    return sql`true`;
  }

  return sql`(${language} IS NULL OR ${language} NOT IN (${sql.join(
    knownLanguages.map((knownLanguage) => sql`${knownLanguage}`),
    sql`, `,
  )}))`;
};
