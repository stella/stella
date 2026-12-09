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
import { reopenCitationsResolvedTo } from "@/api/lib/case-law/citation-resolution-transitions";
import type {
  ReopenedCitations,
  SettleReopenedCitations,
} from "@/api/lib/case-law/citation-resolution-transitions";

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

/** What withdrawing hosts' attachment identifiers changed. */
export type HostIdentifierWithdrawal = {
  /** Host identifiers removed because no claim supported them any more. */
  identifiers: number;
  /** Citations resolved to a host that lost one, queued to be decided again. */
  reopened: ReopenedCitations;
};

/**
 * Call after the attachments' declaration lists have been updated under
 * their hosts' locks: removes each named identifier of its host that no
 * independent or attached claim still supports, and reopens the citations
 * resolved to the hosts that lost one. `recordReopened` receives the
 * reopened count in the same transaction, and `settle` decides the citations
 * reopened inline once the identifiers are gone; the rest wait, hidden from
 * readers, for the host reopen drain.
 */
export const withdrawHostAttachmentIdentifiersTx = async (
  tx: CitationGraphTransaction<Transaction>,
  identifiers: readonly HostAttachmentIdentifier[],
  {
    recordReopened,
    settle,
  }: {
    recordReopened: (
      tx: CitationGraphTransaction<Transaction>,
      count: number,
    ) => void | Promise<void>;
    settle: SettleReopenedCitations;
  },
): Promise<HostIdentifierWithdrawal> => {
  if (identifiers.length === 0) {
    return {
      identifiers: 0,
      reopened: { reopened: 0, citationIds: [], queuedHosts: 0 },
    };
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
    .returning({ decisionId: caseLawDecisionIdentifiers.decisionId });
  // A citation may have matched its host by an identifier just removed, so
  // every edge resolved to a host that lost one is decided again.
  const reopened = await reopenCitationsResolvedTo(
    tx,
    removed.map(({ decisionId }) => decisionId),
    { reason: "identifier-withdrawn", recordReopened },
  );
  await settle(tx, [reopened]);
  return { identifiers: removed.length, reopened };
};
