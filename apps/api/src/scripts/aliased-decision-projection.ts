import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockActiveCorpusProjectionSourceTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import type { DecisionAliasPair } from "@/api/scripts/link-republished-decisions-plan";

/**
 * Derive the projection of both decisions of every pair again, in the
 * transaction that linked or unlinked them. The alias triggers have already
 * set or cleared the duplicate's `retired_at`, so one derivation erases a
 * retired copy from every generation and restores a reinstated one.
 */
export const synchronizeAliasedDecisionsTx = async (
  tx: Transaction,
  pairs: readonly DecisionAliasPair[],
): Promise<void> => {
  const synchronize = async (
    entityId: SafeId<"caseLawDecision">,
  ): Promise<void> => {
    const subject = { family: "case_law", entityId } as const;
    const lock = await lockActiveCorpusProjectionSourceTx(tx, subject);
    if (lock === null) {
      return;
    }
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock,
      subject,
    });
  };
  // Several duplicates may share a canonical, which is derived once.
  const decisionIds = new Set(
    pairs.flatMap(({ canonical, duplicate }) => [canonical.id, duplicate.id]),
  );
  // db-await-in-loop: the projection owner locks and derives one subject; a page holds at most two per pair
  await Promise.all([...decisionIds].map(synchronize));
};
