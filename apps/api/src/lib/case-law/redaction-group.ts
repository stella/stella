import { eq } from "drizzle-orm";

import { caseLawDecisionAliases } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockCaseLawRepublication } from "@/api/lib/db/aggregate-lock";
import type { RemovalEvidence } from "@/api/lib/legal-search/removal-evidence";

/**
 * The decisions one redaction takes: the canonical decision and every copy
 * aliased to it, in id order. A copy's identifiers answer for its canonical
 * decision, so redacting a copy alone would leave a redacted identifier naming
 * a published decision. Erasure resolves its group here.
 *
 * The one exception is an ISIR proceeding strike-off of a copy: that copy is
 * detached (`detachedCanonicalId`) and redacted alone, and the caller withdraws
 * its alias in the same transaction.
 *
 * Takes the republication lock, after the citation graph and before sources and
 * decision rows: the order every case-law writer takes them.
 */
export const resolveRedactionGroupTx = async (
  tx: Transaction,
  decisionId: SafeId<"caseLawDecision">,
  evidence: RemovalEvidence | undefined,
) => {
  const proceedingStrikeOff =
    evidence?.type === "publisher-absence" &&
    evidence.absence === "isir-proceeding-strike-off";
  await lockCaseLawRepublication({
    tx,
    mode: proceedingStrikeOff ? "exclusive" : "shared",
  });
  const aliasForRequestedId = (
    await tx
      .select({ id: caseLawDecisionAliases.canonicalDecisionId })
      .from(caseLawDecisionAliases)
      .where(eq(caseLawDecisionAliases.retiredDecisionId, decisionId))
      .limit(1)
  ).at(0);
  const detachIsirAlias =
    proceedingStrikeOff && aliasForRequestedId !== undefined;
  const canonicalId = detachIsirAlias
    ? decisionId
    : (aliasForRequestedId?.id ?? decisionId);
  const aliases = await tx
    .select({ id: caseLawDecisionAliases.retiredDecisionId })
    .from(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.canonicalDecisionId, canonicalId));
  const decisionIds = [canonicalId, ...aliases.map(({ id }) => id)].toSorted();
  return {
    canonicalId,
    decisionIds,
    detachedCanonicalId: detachIsirAlias ? aliasForRequestedId.id : null,
  };
};
