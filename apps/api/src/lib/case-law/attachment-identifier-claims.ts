import type { SQLWrapper } from "drizzle-orm";
import { and, inArray, sql } from "drizzle-orm";

import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionIdentifiers,
  caseLawHeldDecisionAttachments,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { sameStoredCaseNumberKeySql } from "@/api/lib/case-law/case-number-match-key";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";

/** The post claim uses the same exact typed identity as identifier persistence. */
export const activeAttachmentIdentifierClaimSql = ({
  decisionId,
  type,
  normalizedValue,
}: {
  decisionId: SQLWrapper;
  type: SQLWrapper;
  normalizedValue: SQLWrapper;
}) => sql`EXISTS (
  SELECT 1 FROM ${caseLawHeldDecisionAttachments} attachment
  WHERE attachment.host_decision_id = ${decisionId}
    AND attachment.host_withdrawn_at IS NULL
    AND attachment.declared_identifiers @> jsonb_build_array(jsonb_build_object(
      'type', ${type}, 'normalizedValue', ${normalizedValue})))`;

/** Whether an active attachment still claims the identifier row. */
export const hasAttachmentClaim = activeAttachmentIdentifierClaimSql({
  decisionId: caseLawDecisionIdentifiers.decisionId,
  type: caseLawDecisionIdentifiers.type,
  normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
});

type HostAttachmentIdentifier = {
  decisionId: SafeId<"caseLawDecision">;
  type: DecisionIdentifierType;
  normalizedValue: string;
};

/**
 * Call after the attachments' declaration lists have been updated under
 * their hosts' locks, inside the hosts' resolution write: removes each named
 * identifier of its host that no independent or attached claim still
 * supports. The resolution write reopens what the removal answers
 * differently. Returns the host of each identifier removed.
 */
export const withdrawHostAttachmentIdentifiersTx = async (
  tx: DecisionResolutionWriteTransaction<CitationGraphTransaction<Transaction>>,
  identifiers: readonly HostAttachmentIdentifier[],
): Promise<{ id: SafeId<"caseLawDecision"> }[]> => {
  if (identifiers.length === 0) {
    return [];
  }
  const decisionIds = [
    ...new Set(identifiers.map(({ decisionId }) => decisionId)),
  ];
  // audit: skip — remove only an identifier whose last supporting claim was withdrawn
  const removed = await tx
    .delete(caseLawDecisionIdentifiers)
    .where(
      and(
        inArray(caseLawDecisionIdentifiers.decisionId, decisionIds),
        sql`EXISTS (
        SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(identifiers)}::text::jsonb)
          AS incoming("decisionId" uuid, type text, "normalizedValue" text)
        WHERE incoming."decisionId" = ${caseLawDecisionIdentifiers.decisionId}
          AND incoming.type = ${caseLawDecisionIdentifiers.type}
          AND ${sameStoredCaseNumberKeySql(sql`incoming."normalizedValue"`, caseLawDecisionIdentifiers.normalizedValue)})`,
        sql`cardinality(${caseLawDecisionIdentifiers.independentClaims}) = 0`,
        sql`NOT ${hasAttachmentClaim}`,
      ),
    )
    .returning({ id: caseLawDecisionIdentifiers.decisionId });
  return removed;
};
