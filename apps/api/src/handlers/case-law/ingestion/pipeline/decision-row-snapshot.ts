import { eq, type SQL, sql } from "drizzle-orm";

import {
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawHeldDecisionAttachments,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { DecisionWritePlan } from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import type { SafeId } from "@/api/lib/branded-types";
import type { DecisionIdentifierClaim } from "@/api/lib/case-law/decision-identifier-claims";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import { lockCaseLawDecisionSnapshot } from "@/api/lib/db/aggregate-lock";

type IdentifierType = DecisionWritePlan["identifierRows"][number]["type"];

/** Decision state locked before binding publisher identities or refreshing the row. */
export const replacedDecisionState = async (
  tx: Transaction,
  id: SafeId<"caseLawDecision">,
): Promise<{
  citationKey: string | null;
  country: string;
  court: string;
  courtId: string | null;
  caseNumber: string;
  ecli: string | null;
  docketFamilyKey: string | null;
  language: string;
  decisionDate: string | null;
  holdsDocument: boolean;
  metadata: Record<string, unknown> | null;
  textWithdrawnAt: Date | null;
  textS3Key: string | null;
  normalizedS3Key: string | null;
  astS3Key: string | null;
  identifiers: {
    type: IdentifierType;
    normalizedValue: string;
    value: string;
    declaredAt: Date | null;
    independentClaims: DecisionIdentifierClaim[];
  }[];
} | null> => {
  const rows = await lockCaseLawDecisionSnapshot({
    tx,
    decisions: caseLawDecisions,
    decisionId: id,
    holdsDocument: rowHoldsDocumentFor(caseLawDecisions),
  });
  const row = rows.at(0);
  if (!row) {
    return null;
  }
  const identifiers = await tx
    .select({
      type: caseLawDecisionIdentifiers.type,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
      value: caseLawDecisionIdentifiers.value,
      declaredAt: caseLawDecisionIdentifiers.declaredAt,
      independentClaims: caseLawDecisionIdentifiers.independentClaims,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, id));
  return { ...row, caseNumber: row.storedCaseNumber, identifiers };
};

/** Only a row still eligible for this write can conflict. Aliases are one hop. */
export const hasAttachmentTx = async (
  tx: Transaction,
  where: SQL | undefined,
) => {
  const d = caseLawDecisions;
  const a = caseLawHeldDecisionAttachments;
  const aliases = caseLawDecisionAliases;
  const ids = caseLawDecisionSourceIdentities;
  const [binding] = await tx
    .select({
      bound: sql<boolean>`EXISTS (
        SELECT 1 FROM ${a} WHERE ${a.hostDecisionId} = ${d.id}
        UNION ALL
        SELECT 1 FROM ${aliases}
          WHERE ${aliases.canonicalDecisionId} = ${d.id}
            AND (SELECT true FROM ${a} WHERE ${a.hostDecisionId} = ${aliases.retiredDecisionId} LIMIT 1)
        UNION ALL
        SELECT 1 FROM ${ids}
          JOIN ${a} ON ${a.sourceId} = ${ids.sourceId}
            AND ${a.sourceDocumentId} = ${ids.sourceDocumentId}
          WHERE ${ids.decisionId} = ${d.id} AND ${a.hostDecisionId} IS NOT NULL
      )`,
    })
    .from(d)
    .where(where);
  return binding?.bound === true;
};
