// parser-output-unchanged: [case-law-citations] the record of an absorbed row; citation extraction calls nothing here.
/**
 * The record an absorbed supplement row keeps of the judgment it went into.
 *
 * Ingestion absorbs a standalone supplement row once its judgment composes it
 * (`supplement-absorption.ts`): the row keeps its id, loses its document and
 * publication, and names the judgment here. Public reads of that id follow
 * the record to the judgment, so every link, bookmark and citation of the
 * old id keeps resolving. One owner for the stored shape, because the writer,
 * the fold's selection and the public gate all read it.
 *
 * The record lives in the row's metadata, beside the listing-only marker the
 * absorption sets in the same statement: an observation that makes the row a
 * decision again replaces the metadata, and with it both, so the row cannot
 * be published and absorbed at once.
 */
import type { Column, SQL, SQLWrapper } from "drizzle-orm";
import { sql } from "drizzle-orm";

import {
  DECISION_SUPPLEMENT_KINDS,
  type DecisionSupplementKind,
} from "@stll/case-law-ingestion-core/decision-supplement-kind";

import type { SafeId } from "@/api/lib/branded-types";
import { publishedCaseLawDecisionSqlFor } from "@/api/lib/case-law/published-decisions-sql";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/** Pipeline-owned metadata key of the record. */
export const ABSORBED_INTO_METADATA_KEY = "_stellaAbsorbedInto";

export type DecisionAbsorption = {
  /** The judgment the row went into. */
  decisionId: SafeId<"caseLawDecision">;
  kind: DecisionSupplementKind;
  /**
   * The supplement's publisher id, which is also the row's own. Kept in the
   * record so a public read can address the supplement's blocks in the
   * judgment without being granted the row's publisher id column.
   */
  sourceDocumentId: string;
  /**
   * The prefix the judgment's anchors take in front of the supplement's own,
   * when the row went into a decision that was itself absorbed: the record
   * names the last decision, and this is the way there. Absent otherwise.
   */
  outerAnchorPrefix?: string;
};

const isDecisionSupplementKind = (
  value: unknown,
): value is DecisionSupplementKind =>
  DECISION_SUPPLEMENT_KINDS.some((kind) => kind === value);

/** The stored record, or null when the value is not one. */
export const readDecisionAbsorption = (
  marker: unknown,
): DecisionAbsorption | null => {
  if (!isRecord(marker)) {
    return null;
  }
  const { decisionId, kind, sourceDocumentId, outerAnchorPrefix } = marker;
  return typeof decisionId === "string" &&
    isDecisionSupplementKind(kind) &&
    typeof sourceDocumentId === "string" &&
    (outerAnchorPrefix === undefined || typeof outerAnchorPrefix === "string")
    ? {
        decisionId: brandPersistedCaseLawDecisionId(decisionId),
        kind,
        sourceDocumentId,
        ...(outerAnchorPrefix === undefined ? {} : { outerAnchorPrefix }),
      }
    : null;
};

/** The record as a SQL value: NULL on every row that was never absorbed. */
export const decisionAbsorptionSql = (metadata: Column): SQL =>
  sql`${metadata} -> ${sql.raw(`'${ABSORBED_INTO_METADATA_KEY}'`)}`;

/**
 * The id of the decision the row went into, as text: NULL on every row that
 * was never absorbed. The expression `case_law_decisions_absorbed_into_idx`
 * is built on, so a read of the rows absorbed into a decision seeks it. A
 * statement that names the table under an alias passes the aliased column.
 */
export const decisionAbsorbedIntoSql = (
  metadata: SQLWrapper,
): SQL<string | null> =>
  sql<
    string | null
  >`(${metadata} -> ${sql.raw(`'${ABSORBED_INTO_METADATA_KEY}'`)} ->> 'decisionId')`;

/**
 * The most rows that go into one decision. A decision absorbs its
 * supplements, a handful; the database refuses a record past this many
 * (`ABSORBED_ROWS_MAX_CONSTRAINT`), so a read that takes this many per
 * decision returns every one.
 */
export const DECISION_ABSORBED_ROWS_MAX = 64;

/** The name the database refuses a record past that many under. */
export const ABSORBED_ROWS_MAX_CONSTRAINT =
  "case_law_decision_absorbed_rows_max";

/**
 * Whether a record is a valid one, as SQL over the record: the same answer
 * `readDecisionAbsorption` gives for the value read out. Never NULL for a
 * record that is there.
 */
export const isDecisionAbsorptionSql = (record: SQLWrapper): SQL<boolean> =>
  sql<boolean>`(coalesce(jsonb_typeof(${record} -> 'decisionId') = 'string', false)
    AND coalesce(${record} ->> 'kind' IN (${sql.join(
      DECISION_SUPPLEMENT_KINDS.map((kind) => sql`${kind}`),
      sql`, `,
    )}) AND jsonb_typeof(${record} -> 'kind') = 'string', false)
    AND coalesce(jsonb_typeof(${record} -> 'sourceDocumentId') = 'string', false)
    AND coalesce(jsonb_typeof(${record} -> 'outerAnchorPrefix') = 'string', true))`;

/**
 * The ids of the rows absorbed into the decision `decisionId` names, in id
 * order, as a subquery inside a statement: one seek of
 * `case_law_decisions_absorbed_into_idx` per evaluation. An absorbed row is
 * never published, which the subquery checks as the public gate does.
 *
 * A row whose record names the decision and is not a valid one fails the
 * statement: its id is then text no uuid is read from, which PostgreSQL
 * refuses with that text as the message. So no reader goes on without the
 * row, and none has to check the records itself.
 */
export const rowsAbsorbedIntoSql = (decisionId: SQLWrapper): SQL => sql`
  SELECT CASE
           WHEN ${isDecisionAbsorptionSql(sql`(absorbed.metadata -> ${sql.raw(`'${ABSORBED_INTO_METADATA_KEY}'`)})`)}
           THEN absorbed.id
           ELSE ('invalid absorption record of decision ' || absorbed.id::text)::uuid
         END AS id
    FROM case_law_unredacted_decisions absorbed
   WHERE ${decisionAbsorbedIntoSql(sql`absorbed.metadata`)} = (${decisionId})::text
     AND NOT ${sql.raw(publishedCaseLawDecisionSqlFor("absorbed"))}
   ORDER BY absorbed.id
   LIMIT ${DECISION_ABSORBED_ROWS_MAX}
`;

/** The metadata with the record written, as a SQL value. */
export const metadataWithDecisionAbsorption = (
  metadata: SQL,
  { decisionId, kind, sourceDocumentId, outerAnchorPrefix }: DecisionAbsorption,
): SQL => {
  const record = sql`jsonb_build_object('decisionId', ${decisionId}::text, 'kind', ${kind}::text, 'sourceDocumentId', ${sourceDocumentId}::text)`;
  return sql`jsonb_set(${metadata}, ${sql.raw(`'{${ABSORBED_INTO_METADATA_KEY}}'`)}, ${
    outerAnchorPrefix === undefined || outerAnchorPrefix === ""
      ? record
      : sql`${record} || jsonb_build_object('outerAnchorPrefix', ${outerAnchorPrefix}::text)`
  })`;
};

/**
 * The metadata of a row absorbed into a decision that is itself absorbed
 * now: the record names where that decision went, and its anchors take that
 * decision's prefix in front of those they had. Kept to rows that hold a
 * record (`decisionAbsorbedIntoSql`).
 */
export const metadataWithAbsorptionMoved = (
  metadata: SQLWrapper,
  {
    decisionId,
    anchorPrefix,
  }: { decisionId: SafeId<"caseLawDecision">; anchorPrefix: string },
): SQL => {
  const record = sql`${metadata} -> ${sql.raw(`'${ABSORBED_INTO_METADATA_KEY}'`)}`;
  return sql`jsonb_set(${metadata}, ${sql.raw(`'{${ABSORBED_INTO_METADATA_KEY}}'`)}, (${record}) || jsonb_build_object('decisionId', ${decisionId}::text, 'outerAnchorPrefix', ${anchorPrefix}::text || coalesce(${record} ->> 'outerAnchorPrefix', '')))`;
};

type SupplementAnchorPrefixOptions = Pick<
  DecisionAbsorption,
  "kind" | "sourceDocumentId"
>;

/**
 * The prefix a supplement's block ids and anchors take inside its judgment's
 * document. Both documents number their blocks from one; the prefix keeps
 * them apart, and maps an anchor into the standalone row onto the same block
 * in the judgment.
 */
export const supplementAnchorPrefix = ({
  kind,
  sourceDocumentId,
}: SupplementAnchorPrefixOptions): string => `${kind}-${sourceDocumentId}-`;

/**
 * The prefix an absorbed row's anchors take in the decision its record
 * names: the supplement's own, behind that of any decision between the two.
 */
export const absorbedAnchorPrefix = (absorption: DecisionAbsorption): string =>
  `${absorption.outerAnchorPrefix ?? ""}${supplementAnchorPrefix(absorption)}`;
