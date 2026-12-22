import { and, inArray, sql } from "drizzle-orm";

import { chunk as chunkItems } from "@stll/concurrency/chunk";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import { caseLawDecisionIdentifiers } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  hasAttachmentClaim,
  withdrawHostAttachmentIdentifiersTx,
} from "@/api/lib/case-law/attachment-identifier-claims";
import { sameStoredCaseNumberKeySql } from "@/api/lib/case-law/case-number-match-key";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { DECISION_IDENTIFIER_CLAIM } from "@/api/lib/case-law/decision-identifier-claims";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  savedDecisionId,
  type SavedDecisionState,
  savedSatelliteInsert,
  savedSatelliteRows,
} from "@/api/lib/case-law/saved-decision-state";

/** Identifier rows change only inside the decision's resolution write. */
type IdentifierWriteTransaction = DecisionResolutionWriteTransaction<
  CitationGraphTransaction<Transaction>
>;

type ClaimedDecisionIdentifier = {
  type: DecisionIdentifierType;
  value: string;
  normalizedValue: string;
};

// Old undeclared rows were derived by the host. Old declarations may have
// several owners, so their unverified claim must survive a withdrawal.
const knownIndependentClaims = sql`CASE
  WHEN ${caseLawDecisionIdentifiers.declaredAt} IS NULL
    AND ${caseLawDecisionIdentifiers.independentClaims} = ARRAY[${DECISION_IDENTIFIER_CLAIM.UNVERIFIED}]::varchar[]
  THEN ARRAY[${DECISION_IDENTIFIER_CLAIM.HOST}]::varchar[]
  ELSE ${caseLawDecisionIdentifiers.independentClaims} END`;

/** Rows per insert: one statement binds at most 65,535 parameters. */
const IDENTIFIER_INSERT_BATCH = 2000;

type RefreshHostIdentifierOptions = {
  decisionId: SafeId<"caseLawDecision">;
  identifiers: readonly ClaimedDecisionIdentifier[];
};

type ReconcileHostIdentifierClaimsOptions = {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  identifiers: readonly (ClaimedDecisionIdentifier & {
    decisionId: SafeId<"caseLawDecision">;
  })[];
};

/** One bounded bulk claim update serves live refresh and stored-identifier projection. */
export const reconcileHostIdentifierClaimsTx = async (
  tx: IdentifierWriteTransaction,
  { decisionIds, identifiers }: ReconcileHostIdentifierClaimsOptions,
): Promise<void> => {
  if (decisionIds.length === 0) {
    return;
  }
  const hostClaim = DECISION_IDENTIFIER_CLAIM.HOST;
  const observed = sql`EXISTS (
    SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(identifiers)}::text::jsonb)
      AS incoming("decisionId" uuid, type text, "normalizedValue" text)
    WHERE incoming."decisionId" = ${caseLawDecisionIdentifiers.decisionId}
      AND incoming.type = ${caseLawDecisionIdentifiers.type}
      AND ${sameStoredCaseNumberKeySql(sql`incoming."normalizedValue"`, caseLawDecisionIdentifiers.normalizedValue)})`;
  const desiredClaims = sql`CASE WHEN ${observed} THEN
      CASE WHEN ${knownIndependentClaims} @> ARRAY[${hostClaim}]::varchar[]
        THEN ${knownIndependentClaims} ELSE array_append(${knownIndependentClaims}, ${hostClaim}) END
    ELSE array_remove(${knownIndependentClaims}, ${hostClaim}) END`;
  const claims = replayWrite(caseLawDecisionIdentifiers, {
    independentClaims: desiredClaims,
  });
  // audit: skip — canonical public decision identifier ownership
  await tx
    .update(caseLawDecisionIdentifiers)
    .set(claims.set)
    .where(
      and(
        sql`${caseLawDecisionIdentifiers.decisionId} IN (
      SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(decisionIds)}::text::jsonb))`,
        claims.setWhere,
      ),
    );
};

/** Replace one decision's host claims ({@link refreshIdentifiersOfHostsTx}). */
export const refreshHostDecisionIdentifiersTx = async (
  tx: IdentifierWriteTransaction,
  host: RefreshHostIdentifierOptions,
): Promise<void> => {
  await refreshIdentifiersOfHostsTx(tx, [host]);
};

/**
 * Replace only each host's independent claim, preserving aliases and publisher
 * posts: the same three statements for one decision or a chunk of them.
 */
export const refreshIdentifiersOfHostsTx = async (
  tx: IdentifierWriteTransaction,
  hosts: readonly RefreshHostIdentifierOptions[],
): Promise<void> => {
  if (hosts.length === 0) {
    return;
  }
  const hostClaim = DECISION_IDENTIFIER_CLAIM.HOST;
  const decisionIds = hosts.map(({ decisionId }) => decisionId);
  const claimed = hosts.flatMap(({ decisionId, identifiers }) =>
    identifiers.map((identifier) => ({ decisionId, ...identifier })),
  );
  await reconcileHostIdentifierClaimsTx(tx, {
    decisionIds,
    identifiers: claimed,
  });
  // audit: skip — remove only identifiers that have no independent or attached owner
  await tx
    .delete(caseLawDecisionIdentifiers)
    .where(
      and(
        inArray(caseLawDecisionIdentifiers.decisionId, decisionIds),
        sql`cardinality(${caseLawDecisionIdentifiers.independentClaims}) = 0`,
        sql`NOT ${hasAttachmentClaim}`,
      ),
    );
  const spelling = replayWrite(caseLawDecisionIdentifiers, {
    value: sql`excluded.value`,
  });
  for (const batch of chunkItems(claimed, IDENTIFIER_INSERT_BATCH)) {
    // audit: skip — canonical public decision identifier ownership
    await tx
      .insert(caseLawDecisionIdentifiers)
      .values(
        batch.map((identifier) => ({
          ...identifier,
          independentClaims: [hostClaim],
        })),
      )
      .onConflictDoUpdate({
        target: [
          caseLawDecisionIdentifiers.decisionId,
          caseLawDecisionIdentifiers.type,
          caseLawDecisionIdentifiers.normalizedValue,
        ],
        set: spelling.set,
        setWhere: spelling.setWhere,
      });
  }
};

/**
 * Write each decision's saved identifiers back, undoing what a refresh of its
 * host's claims did since: the spelling, the host's claim and the claims a
 * refresh settles (`knownIndependentClaims`). What anyone else claimed or
 * withdrew since stands: an identifier only they hold stays, and one they
 * gave up does not return.
 */
export const restoreIdentifiersOfHostsTx = async (
  tx: IdentifierWriteTransaction,
  states: readonly SavedDecisionState[],
): Promise<void> => {
  if (states.length === 0) {
    return;
  }
  const decisionIds = states.map(({ decisionId }) => decisionId);
  const { relation, column } = savedSatelliteRows(states, "identifiers");
  const ofSaved = sql`${savedDecisionId} = ${caseLawDecisionIdentifiers.decisionId}
    AND ${column("type")} = ${caseLawDecisionIdentifiers.type}
    AND ${sameStoredCaseNumberKeySql(column("normalizedValue"), caseLawDecisionIdentifiers.normalizedValue)}`;
  const refreshed = sql`ARRAY[${DECISION_IDENTIFIER_CLAIM.HOST}, ${DECISION_IDENTIFIER_CLAIM.UNVERIFIED}]::varchar[]`;
  const unsaved = replayWrite(caseLawDecisionIdentifiers, {
    independentClaims: sql`array_remove(${caseLawDecisionIdentifiers.independentClaims}, ${DECISION_IDENTIFIER_CLAIM.HOST})`,
  });
  // audit: skip — canonical public decision identifier ownership
  await tx
    .update(caseLawDecisionIdentifiers)
    .set(unsaved.set)
    .where(
      and(
        inArray(caseLawDecisionIdentifiers.decisionId, decisionIds),
        sql`NOT EXISTS (SELECT 1 FROM ${relation} WHERE ${ofSaved})`,
        unsaved.setWhere,
      ),
    );
  const saved = replayWrite(caseLawDecisionIdentifiers, {
    value: column("value"),
    createdAt: column("createdAt"),
    independentClaims: sql`ARRAY(
        SELECT claim FROM unnest(${column("independentClaims")}) WITH ORDINALITY AS held(claim, ordinal)
        WHERE claim = ANY(${refreshed})
           OR claim = ANY(${caseLawDecisionIdentifiers.independentClaims})
        ORDER BY ordinal
      ) || ARRAY(
        SELECT claim FROM unnest(${caseLawDecisionIdentifiers.independentClaims}) WITH ORDINALITY AS since(claim, ordinal)
        WHERE claim <> ${DECISION_IDENTIFIER_CLAIM.HOST}
          AND claim <> ALL(${column("independentClaims")})
        ORDER BY ordinal
      )`,
  });
  // audit: skip — canonical public decision identifier ownership
  await tx
    .update(caseLawDecisionIdentifiers)
    .set(saved.set)
    .from(relation)
    .where(and(ofSaved, saved.setWhere));
  // audit: skip — remove only identifiers that have no independent or attached owner
  await tx
    .delete(caseLawDecisionIdentifiers)
    .where(
      and(
        inArray(caseLawDecisionIdentifiers.decisionId, decisionIds),
        sql`cardinality(${caseLawDecisionIdentifiers.independentClaims}) = 0`,
        sql`NOT ${hasAttachmentClaim}`,
      ),
    );
  // A refresh deletes only rows nobody else claims, so one that is gone
  // returns under the claims a refresh takes away, and no others.
  const returned = sql`ARRAY(
    SELECT claim FROM unnest(${column("independentClaims")}) WITH ORDINALITY AS held(claim, ordinal)
    WHERE claim = ANY(${refreshed}) ORDER BY ordinal)`;
  const { columns, values } = savedSatelliteInsert("identifiers", {
    independentClaims: returned,
  });
  // audit: skip — canonical public decision identifier ownership
  await tx.execute(sql`
    INSERT INTO ${caseLawDecisionIdentifiers} (${columns})
    SELECT ${values} FROM ${relation}
    WHERE cardinality(${returned}) > 0
    ON CONFLICT DO NOTHING
  `);
};

type DeclareDecisionIdentifierOptions = RefreshHostIdentifierOptions & {
  claim:
    | { type: "attachment"; observedAt: Date }
    | { type: "retired-alias"; observedAt: Date };
};

/** Declaration producers retain their claim without replacing any existing support. */
export const declareDecisionIdentifiersTx = async (
  tx: IdentifierWriteTransaction,
  { decisionId, identifiers, claim }: DeclareDecisionIdentifierOptions,
): Promise<void> => {
  if (identifiers.length === 0) {
    return;
  }
  const independentClaims =
    claim.type === "attachment"
      ? knownIndependentClaims
      : sql`CASE WHEN ${knownIndependentClaims} @> ARRAY[${DECISION_IDENTIFIER_CLAIM.RETIRED_ALIAS}]::varchar[]
      THEN ${knownIndependentClaims}
      ELSE array_append(${knownIndependentClaims}, ${DECISION_IDENTIFIER_CLAIM.RETIRED_ALIAS}) END`;
  const declaration = replayWrite(caseLawDecisionIdentifiers, {
    declaredAt: sql`coalesce(${caseLawDecisionIdentifiers.declaredAt}, excluded.declared_at)`,
    independentClaims,
  });
  // audit: skip — source-attributed declarations on a canonical public decision
  await tx
    .insert(caseLawDecisionIdentifiers)
    .values(
      identifiers.map((identifier) => ({
        decisionId,
        ...identifier,
        declaredAt: claim.observedAt,
        independentClaims:
          claim.type === "attachment"
            ? []
            : [DECISION_IDENTIFIER_CLAIM.RETIRED_ALIAS],
      })),
    )
    .onConflictDoUpdate({
      target: [
        caseLawDecisionIdentifiers.decisionId,
        caseLawDecisionIdentifiers.type,
        caseLawDecisionIdentifiers.normalizedValue,
      ],
      set: declaration.set,
      setWhere: declaration.setWhere,
    });
};

/**
 * Call after the attachment's declaration list has been updated under the
 * host lock, inside the host's resolution write.
 */
export const withdrawAttachmentIdentifiersTx = async (
  tx: IdentifierWriteTransaction,
  { decisionId, identifiers }: RefreshHostIdentifierOptions,
): Promise<void> => {
  await withdrawHostAttachmentIdentifiersTx(
    tx,
    identifiers.map((identifier) => ({ decisionId, ...identifier })),
  );
};
