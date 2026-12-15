// parser-output-unchanged: [case-law-citations] retype reads serve the resolution write owner's snapshot; extracted citations are unchanged.
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { citingJurisdictionsReaching } from "@/api/lib/case-law/citation-jurisdiction-policy";
import {
  effectiveCitationIdentifierTypeSql,
  effectiveCitationIdentifierValueSql,
} from "@/api/lib/case-law/citation-resolution-status";

import identifierRetypes from "./identifier-retypes.json" with { type: "json" };

/**
 * A stored value a source's parser has moved from one identifier type to
 * another. Rows the parser stamped below `sinceParserVersion` still hold the
 * value under `from`; a citation typed `to` reads those rows' `from`
 * identifiers too, so the move unlinks nothing while the source is re-parsed.
 * Each holder row answers by its own parser stamp, so the read retires row by
 * row as the rows are written again, and matches nothing once all are.
 *
 * Every entry is temporary. It is deleted once `identifierRetypeOutstandingSql`
 * counts nothing for it: no row of the source stamped below
 * `sinceParserVersion`, and no citation still read as `from` whose value has
 * `toValuePattern`'s shape, written where a citation can reach the source.
 */
const IDENTIFIER_RETYPE_SCHEMA = v.strictObject({
  adapterKey: v.picklist(Object.values(ADAPTER_KEYS)),
  sinceParserVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  from: v.picklist(Object.values(DECISION_IDENTIFIER_TYPES)),
  to: v.picklist(Object.values(DECISION_IDENTIFIER_TYPES)),
  /**
   * The normalized value of a `to` identifier, anchored, in the syntax both
   * JavaScript (`u` flag) and Postgres regular expressions read alike: a
   * citation stored under `from` with such a value waits for its retype.
   */
  toValuePattern: v.pipe(v.string(), v.startsWith("^"), v.endsWith("$")),
  /** What the source's earlier parser stored the value as. */
  reason: v.pipe(v.string(), v.trim(), v.minLength(1)),
});

export type DeclaredIdentifierRetype = v.InferOutput<
  typeof IDENTIFIER_RETYPE_SCHEMA
>;

/** The one list of retypes, kept as JSON so tooling reads it without imports. */
export const IDENTIFIER_RETYPES: readonly DeclaredIdentifierRetype[] = v.parse(
  v.array(IDENTIFIER_RETYPE_SCHEMA),
  identifierRetypes,
);

/** The jurisdiction the retype's source holds its decisions in. */
const retypedJurisdiction = ({
  adapterKey,
}: DeclaredIdentifierRetype): CaseLawJurisdiction =>
  ADAPTER_MANIFESTS[adapterKey].country;

/**
 * What still reads through `retype`: the source's rows stamped below
 * `sinceParserVersion` (a row without a stamp is one), and the citations the
 * resolver reads as `from` (an untyped row reads as a case number) whose
 * value is a `to` value, written in a jurisdiction whose citations reach the
 * source's. One row of two counts; the entry is deleted once both read zero.
 */
export const identifierRetypeOutstandingSql = (
  retype: DeclaredIdentifierRetype,
): SQL => {
  const { adapterKey, sinceParserVersion, from, toValuePattern } = retype;
  const citingJurisdictions = citingJurisdictionsReaching(
    retypedJurisdiction(retype),
    from,
  );
  return sql`
  SELECT
    (SELECT count(*)::int
       FROM ${caseLawDecisions} holder
      WHERE ${ofRetypedSourceSql(sql.raw("holder"), adapterKey)}
        AND coalesce(holder.parser_version, 0) < ${sinceParserVersion}
    ) AS "holderRowsBelowSince",
    (SELECT count(*)::int
       FROM ${caseLawCitations} citation
       JOIN ${caseLawDecisions} citing
         ON citing.id = citation.citing_decision_id
      WHERE ${effectiveCitationIdentifierTypeSql(sql.raw("citation.identifier_type"))} = ${from}
        AND ${effectiveCitationIdentifierValueSql(
          sql.raw("citation.normalized_identifier_value"),
          sql.raw("citation.citation_key"),
        )} ~ ${toValuePattern}
        AND citing.country IN (${sql.join(
          citingJurisdictions.map((jurisdiction) => sql`${jurisdiction}`),
          sql`, `,
        )})
    ) AS "citationsAwaitingRetype"`;
};

type IdentifierTypeReadOptions = {
  /** The holder's identifier row. */
  identifier: SQLWrapper;
  /** The holder's decision row. */
  holder: SQLWrapper;
  /** The citation's stored type; NULL reads as a case number. */
  citationType: SQLWrapper;
};

/** A citation's type as the resolver reads it: an untyped row is a docket. */
const citationOwnTypeSql = (citationType: SQLWrapper): SQL =>
  sql`coalesce(${citationType}, ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER})`;

/** The holder row is one the retype's source stored. */
const ofRetypedSourceSql = (holder: SQLWrapper, adapterKey: AdapterKey) =>
  sql`${holder}.source_id = ANY (ARRAY(
        SELECT retyped_source.id
          FROM ${caseLawSources} retyped_source
         WHERE retyped_source.adapter_key = ${adapterKey}
      ))`;

/**
 * The holder identifier rows a citation of `citationType` reads: those of
 * its own type, and across each retype of its source, either way:
 *
 * - A citation typed `to` reads `from` identifiers on rows the parser has not
 *   written again since the retype (a row without a stamp is one of them).
 *   This retires row by row as the source is re-parsed.
 * - A citation typed `from` reads the source's `to` identifiers, which only a
 *   parser since the retype writes: a citation stored before the retype,
 *   until it is extracted or reconciled again under the type it now gets. A value read this way equals the
 *   stored one in full or not at all, and the time rule holds for it, since
 *   `from` is not a document-number type; a value that is really of `from`'s
 *   kind is never stored under `to`, so it gains nothing here.
 */
export const identifierTypeReadSql = ({
  identifier,
  holder,
  citationType,
}: IdentifierTypeReadOptions): SQL => {
  const own = citationOwnTypeSql(citationType);
  const stamp = sql`coalesce(${holder}.parser_version, 0)`;
  const retyped = IDENTIFIER_RETYPES.flatMap(
    ({ adapterKey, sinceParserVersion, from, to }) => [
      sql`(
            ${own} = ${to}
        AND ${identifier}.type = ${from}
        AND ${stamp} < ${sinceParserVersion}
        AND ${ofRetypedSourceSql(holder, adapterKey)}
      )`,
      sql`(
            ${own} = ${from}
        AND ${identifier}.type = ${to}
        AND ${ofRetypedSourceSql(holder, adapterKey)}
      )`,
    ],
  );
  // The type list stays one array the (type, match key) index probes; the
  // rows each type admits are told apart after it.
  const types = sql.join([own, ...retypeCounterpartsSql(own)], sql`, `);
  return sql`(${identifier}.type = ANY (ARRAY[${types}]::varchar[])
    AND (${identifier}.type = ${own}${sql.join(
      retyped.map((read) => sql` OR ${read}`),
    )}))`;
};

/**
 * Whether each retype reads a holder row's `from` identifiers, in list order:
 * a row of the retype's source its parser has not stamped since the retype.
 * The only way resolution reads `parser_version`, so a re-parse changes what
 * resolution reads exactly where one of these flips.
 */
export const identifierRetypeReadsSql = (holder: SQLWrapper): SQL =>
  IDENTIFIER_RETYPES.length === 0
    ? sql`ARRAY[]::boolean[]`
    : sql`ARRAY[${sql.join(
        IDENTIFIER_RETYPES.map(
          ({ adapterKey, sinceParserVersion }) =>
            sql`COALESCE(coalesce(${holder}.parser_version, 0) < ${sinceParserVersion} AND ${ofRetypedSourceSql(holder, adapterKey)}, false)`,
        ),
        sql`, `,
      )}]::boolean[]`;

/**
 * Whether a holder whose `identifierRetypeReadsSql` flags are `reads` has a
 * retype reading its `from` identifiers: such a row's `from` identifier also
 * answers citations typed `to`, which no other column of the holder does.
 */
export const retypeReadsFrom = (
  reads: readonly boolean[],
  from: DecisionIdentifierType,
): boolean =>
  IDENTIFIER_RETYPES.some(
    (retype, index) => retype.from === from && reads[index] === true,
  );

/** The types a retype pairs with `type`, NULL where it pairs with none. */
const retypeCounterpartsSql = (type: SQLWrapper): SQL[] =>
  IDENTIFIER_RETYPES.map(
    ({ from, to }) =>
      sql`CASE WHEN ${type} = ${to} THEN ${from}::varchar WHEN ${type} = ${from} THEN ${to}::varchar END`,
  );

const linkedTypesAcross = (
  type: DecisionIdentifierType,
  retypes: readonly DeclaredIdentifierRetype[],
): DecisionIdentifierType[] => [
  type,
  ...retypes.flatMap(({ from, to }): DecisionIdentifierType[] => {
    if (type === to) {
      return [from];
    }
    return type === from ? [to] : [];
  }),
];

/** `type` and every type a retype pairs it with: `retypeLinkedTypesSql` in TS. */
export const retypeLinkedTypes = (
  type: DecisionIdentifierType,
): DecisionIdentifierType[] => linkedTypesAcross(type, IDENTIFIER_RETYPES);

/**
 * The types an identifier of a decision held in `jurisdiction` may answer a
 * citation under: its own, and those of the retypes whose source holds its
 * decisions there. A decision held elsewhere is no row of a retyped source,
 * so `identifierTypeReadSql` admits it under its own type only.
 */
export const retypeLinkedTypesHeldIn = (
  type: DecisionIdentifierType,
  jurisdiction: CaseLawJurisdiction,
): DecisionIdentifierType[] =>
  linkedTypesAcross(
    type,
    IDENTIFIER_RETYPES.filter(
      (retype) => retypedJurisdiction(retype) === jurisdiction,
    ),
  );

/**
 * `type` and every type a retype pairs it with, as one array. Reopening
 * reads by it: an identifier arriving or moving under either type of a pair
 * may answer a citation of the other, and the resolver decides which.
 */
export const retypeLinkedTypesSql = (type: SQLWrapper): SQL =>
  sql`ARRAY[${sql.join([sql`${type}`, ...retypeCounterpartsSql(type)], sql`, `)}]::varchar[]`;
