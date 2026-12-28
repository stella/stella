// parser-output-unchanged: [case-law-citations] pure code move of SQL sheet and decision-type helpers from citation-resolution.ts; emitted SQL and extracted citations are unchanged.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  DECISION_ECLI_SHEET_SCHEMES,
  DECISION_SHEET_SOURCES,
  DECISION_STATED_SHEET_MAX_DIGITS,
} from "@stll/api-contract/decision-query-intent";
import type { DecisionSheetSource } from "@stll/api-contract/decision-query-intent";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import { caseLawDecisionIdentifiers } from "@/api/db/schema";
import { caseNumberKeysMatchSql } from "@/api/lib/case-law/case-number-match-key";

export const decisionTypeArray = (types: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    types.map((type) => sql`${type}`),
    sql`, `,
  )}]::varchar[]`;

/** A digit run as a number reads, so `033` and `33` compare equal. */
const numeralSql = (digits: SQL): SQL =>
  sql`regexp_replace(${digits}, '^0+(?=[0-9])', '')`;

/** A file key's numbers in order, without leading zeros: `8.287.2020`. */
const familyNumbersSql = (familyKey: SQL): SQL => sql`
  btrim(regexp_replace(regexp_replace(
    '.' || regexp_replace(${familyKey}, '[^0-9]+', '.', 'g') || '.',
    '\\.0+(?=[0-9])', '.', 'g'),
    '\\.\\.+', '.', 'g'), '.')`;

const ECLI_SHEET_SCHEMES = Object.keys(DECISION_ECLI_SHEET_SCHEMES);

/** An ECLI's ordinal: everything after its fourth colon, or null. */
const ecliOrdinalSql = (ecli: SQL): SQL =>
  sql`substring(${ecli} from '^(?:[^:]*:){4}(.*)$')`;

/**
 * The all-digit segments of an ordinal before its last one, each without
 * leading zeros, between dots: `8.As.287.2020.33` reads `.8.287.2020.`.
 */
const ecliLeadingNumbersSql = (ordinal: SQL): SQL => sql`
  regexp_replace(regexp_replace(
    '.' || regexp_replace(${ordinal}, '\\.?[^.]*$', '') || '.',
    '\\.(?=\\.)|\\.[^.]*[^0-9.][^.]*(?=\\.)', '', 'g'),
    '\\.0+(?=[0-9])', '.', 'g')`;

const identifierValuesSql = (
  holder: SQL,
  type: DecisionIdentifierType,
): SQL => sql`
  SELECT sheet_identifier.value
    FROM ${caseLawDecisionIdentifiers} sheet_identifier
   WHERE sheet_identifier.decision_id = ${holder}.id
     AND sheet_identifier.type = ${type}`;

type SheetSourceSql =
  | { kind: "read"; values: (holder: SQL) => SQL }
  | { kind: "lookup-only"; reason: string };

const DOCKET_READ_BY_GRAMMAR =
  "a docket spelling is read through its jurisdiction's grammar";

const SHEET_SOURCE_SQL = {
  "case-number": { kind: "lookup-only", reason: DOCKET_READ_BY_GRAMMAR },
  "published-case-number": {
    kind: "lookup-only",
    reason: DOCKET_READ_BY_GRAMMAR,
  },
  "case-number-identifier": {
    kind: "lookup-only",
    reason: DOCKET_READ_BY_GRAMMAR,
  },
  "recorded-sheet": {
    kind: "read",
    values: (holder) => sql`VALUES (${holder}.metadata ->> 'sheetNumber')`,
  },
  ecli: {
    kind: "read",
    values: (holder) => sql`VALUES (${holder}.ecli::text)`,
  },
  "ecli-identifier": {
    kind: "read",
    values: (holder) =>
      identifierValuesSql(holder, DECISION_IDENTIFIER_TYPES.ECLI),
  },
} as const satisfies Record<DecisionSheetSource, SheetSourceSql>;

type SqlReadSheetSource = {
  [
    TSource in DecisionSheetSource
  ]: (typeof SHEET_SOURCE_SQL)[TSource]["kind"] extends "read"
    ? TSource
    : never;
}[DecisionSheetSource];

type SqlReadSheetSourceEntry = Extract<
  (typeof DECISION_SHEET_SOURCES)[number],
  { source: SqlReadSheetSource }
>;

const SQL_READ_SHEET_SOURCE_ENTRIES = DECISION_SHEET_SOURCES.filter(
  (entry): entry is SqlReadSheetSourceEntry =>
    SHEET_SOURCE_SQL[entry.source].kind === "read",
);

/**
 * The sheet sources the resolver's SQL adjudicates from, which a lookup
 * restricted to them (`resolveDecisionIdentity`'s `sheetSources`) must agree
 * with.
 */
export const SQL_READ_SHEET_SOURCES: ReadonlySet<DecisionSheetSource> = new Set(
  SQL_READ_SHEET_SOURCE_ENTRIES.map(({ source }) => source),
);

type CitedSheet = {
  /** The printed sheet, digits only. */
  sheetNumber: SQL;
  /** The cited file's key, as a citation's `citation_key` holds it. */
  familyKey: SQL;
};

const SHEET_READING_SQL = {
  ecli: (value, { familyKey, sheetNumber }) => {
    const ordinal = ecliOrdinalSql(value);
    const last = sql`substring(${ordinal} from '([^.]*)$')`;
    const suffix = sql`('.' || ${familyNumbersSql(familyKey)} || '.')`;
    return sql`(
          upper(split_part(${value}, ':', 2) || ':' || split_part(${value}, ':', 3))
            IN (${sql.join(
              ECLI_SHEET_SCHEMES.map((scheme) => sql`${scheme}`),
              sql`, `,
            )})
      AND ${last} ~ '^[0-9]+$'
      AND ${numeralSql(last)} = ${numeralSql(sheetNumber)}
      AND ${familyNumbersSql(familyKey)} <> ''
      AND right(${ecliLeadingNumbersSql(ordinal)}, length(${suffix})) = ${suffix}
    )`;
  },
  stated: (value, { sheetNumber, familyKey }, holder) => sql`(
        btrim(${value}) ~ ${String.raw`^[0-9]{1,${String(DECISION_STATED_SHEET_MAX_DIGITS)}}$`}
    AND ${numeralSql(sql`btrim(${value})`)} = ${numeralSql(sheetNumber)}
    AND ${caseNumberKeysMatchSql(sql`${holder}.citation_key`, familyKey)}
    AND ${holder}.docket_family_key IS NOT NULL
  )`,
} as const satisfies Record<
  SqlReadSheetSourceEntry["reading"],
  (value: SQL, cited: CitedSheet, holder: SQL) => SQL
>;

const HOLDER_SHEET_COLUMNS = [
  "metadata",
  "citation_key",
  "docket_family_key",
] as const;

export const holderSheetColumnsSql = (holder: SQL): SQL =>
  sql.join(
    HOLDER_SHEET_COLUMNS.map((column) => sql`${holder}.${sql.raw(column)}`),
    sql`, `,
  );

type HolderAnswersSheetSqlOptions = CitedSheet & {
  /** The candidate decision's alias. */
  holder: SQL;
};

/**
 * A candidate that answers to the sheet the citing text printed, known from
 * a sheet source SQL reads (`SQL_READ_SHEET_SOURCES`).
 */
export const holderAnswersSheetSql = ({
  holder,
  sheetNumber,
  familyKey,
}: HolderAnswersSheetSqlOptions): SQL => {
  const value = sql.raw("sheet_source.value");
  return sql`(
    ${sheetNumber} IS NOT NULL
    AND (${sql.join(
      SQL_READ_SHEET_SOURCE_ENTRIES.map(
        ({ source, reading }) => sql`EXISTS (
          SELECT 1
            FROM (${SHEET_SOURCE_SQL[source].values(holder)}) AS sheet_source(value)
           WHERE ${SHEET_READING_SQL[reading](value, { sheetNumber, familyKey }, holder)}
        )`,
      ),
      sql` OR `,
    )})
  )`;
};

/**
 * A candidate's stored decision type as the type rules compare it: folded by
 * the database's own `lower()`, under the column's collation.
 */
export const decisionTypeKeySql = (holder: SQL): SQL =>
  sql`lower(${holder}.decision_type)`;
