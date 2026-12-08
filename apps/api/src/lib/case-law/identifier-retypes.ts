import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import { caseLawSources } from "@/api/db/schema";

import identifierRetypes from "./identifier-retypes.json" with { type: "json" };

/**
 * A stored value a source's parser has moved from one identifier type to
 * another. Rows the parser stamped below `sinceParserVersion` still hold the
 * value under `from`; a citation typed `to` reads those rows' `from`
 * identifiers too, so the move unlinks nothing while the source is re-parsed.
 * Each holder row answers by its own parser stamp, so the read retires row by
 * row as the rows are written again, and matches nothing once all are.
 */
const IDENTIFIER_RETYPE_SCHEMA = v.strictObject({
  adapterKey: v.picklist(Object.values(ADAPTER_KEYS)),
  sinceParserVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  from: v.picklist(Object.values(DECISION_IDENTIFIER_TYPES)),
  to: v.picklist(Object.values(DECISION_IDENTIFIER_TYPES)),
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

type IdentifierTypeReadOptions = {
  /** The holder's identifier row. */
  identifier: SQLWrapper;
  /** The holder's decision row. */
  holder: SQLWrapper;
  /** The citation's stored type; NULL reads as a case number. */
  citationType: SQLWrapper;
};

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
  const own = sql`coalesce(${citationType}, ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER})`;
  const stamp = sql`coalesce(${holder}.parser_version, 0)`;
  const retyped = IDENTIFIER_RETYPES.flatMap(
    ({ adapterKey, sinceParserVersion, from, to }) => [
      sql`(
            ${citationType} = ${to}
        AND ${identifier}.type = ${from}
        AND ${stamp} < ${sinceParserVersion}
        AND ${ofRetypedSourceSql(holder, adapterKey)}
      )`,
      sql`(
            ${citationType} = ${from}
        AND ${identifier}.type = ${to}
        AND ${ofRetypedSourceSql(holder, adapterKey)}
      )`,
    ],
  );
  // The type list stays one array the (type, match key) index probes; the
  // rows each type admits are told apart after it.
  const types = sql.join(
    [own, ...retypeCounterpartsSql(citationType)],
    sql`, `,
  );
  return sql`(${identifier}.type = ANY (ARRAY[${types}]::varchar[])
    AND (${identifier}.type = ${own}${sql.join(
      retyped.map((read) => sql` OR ${read}`),
    )}))`;
};

/** The types a retype pairs with `type`, NULL where it pairs with none. */
const retypeCounterpartsSql = (type: SQLWrapper): SQL[] =>
  IDENTIFIER_RETYPES.map(
    ({ from, to }) =>
      sql`CASE WHEN ${type} = ${to} THEN ${from}::varchar WHEN ${type} = ${from} THEN ${to}::varchar END`,
  );

/** `type` and every type a retype pairs it with: `retypeLinkedTypesSql` in TS. */
export const retypeLinkedTypes = (
  type: DecisionIdentifierType,
): DecisionIdentifierType[] => [
  type,
  ...IDENTIFIER_RETYPES.flatMap(({ from, to }): DecisionIdentifierType[] => {
    if (type === to) {
      return [from];
    }
    return type === from ? [to] : [];
  }),
];

/**
 * `type` and every type a retype pairs it with, as one array. Reopening
 * reads by it: an identifier arriving or moving under either type of a pair
 * may answer a citation of the other, and the resolver decides which.
 */
export const retypeLinkedTypesSql = (type: SQLWrapper): SQL =>
  sql`ARRAY[${sql.join([sql`${type}`, ...retypeCounterpartsSql(type)], sql`, `)}]::varchar[]`;
