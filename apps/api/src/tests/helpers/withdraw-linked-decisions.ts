import { expect } from "bun:test";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
} from "@/api/db/schema";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import type { SafeId } from "@/api/lib/branded-types";

import { interruptedScopedDb } from "./test-transaction";

type WithdrawalFixture = {
  scopedDb: ScopedDb;
  canonical: SafeId<"caseLawDecision">;
  members: SafeId<"caseLawDecision">[];
  afterMark?: () => Promise<void>;
};

export const withdrawLinkedDecisions = async ({
  scopedDb,
  canonical,
  members,
  afterMark,
}: WithdrawalFixture) => {
  const aliases = members.map((retiredDecisionId) => ({
    canonicalDecisionId: canonical,
    retiredDecisionId,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
  }));
  if (aliases.length > 0) {
    await scopedDb((tx) => tx.insert(caseLawDecisionAliases).values(aliases));
  }
  const outcome = await withdrawCaseLawDecisionDocument({
    decisionId: canonical,
    scopedDb: afterMark
      ? interruptedScopedDb(scopedDb, { nth: 2, between: afterMark })
      : scopedDb,
    removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
    reason: "Withdraw linked documents",
  });
  expect(outcome.unwrap()).toEqual({ type: "withdrawn" });
};
