/**
 * A supplement of a redacted judgment is never public on its own. Absorbed,
 * it leaves publication with its row; a row that stands beside the judgment
 * instead, because the judgment takes no more rows, is withheld here: it is
 * withdrawn and unpublished, so no public read shows it, and everything it
 * stores stays. A redaction does this to the supplements still standing
 * beside the decision it takes down (`erasure.ts`), and a refused absorption
 * to the row it leaves beside a decision already redacted
 * (`supplement-absorption.ts`).
 *
 * The hold it records is refused: no schedule retries it, the census counts
 * it, and the supplement's next placement takes the row to the judgment the
 * hold names, which absorbs it or leaves it withheld. No placement publishes
 * it again (`withheldByTakedownSql`, `absorptionWithdrawalEnd`).
 *
 * A redaction reads the supplements it withholds under their dockets' locks
 * (`lockSupplementDocketsTx`), and confirms them again under the rows' locks:
 * a placement that moved one off the decision first is seen, and one that
 * comes later waits.
 */
import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import {
  absorptionMeetsRedaction,
  supplementRowStands,
} from "@/api/handlers/case-law/ingestion/absorption-row-locks";
import type { StandingSupplement } from "@/api/handlers/case-law/ingestion/absorption-row-locks";
import { withdrawKeepingDocumentTx } from "@/api/handlers/case-law/withdraw-document";
import type { SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { DECISION_ABSORBED_ROWS_MAX } from "@/api/lib/case-law/decision-absorption";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { removeDecisionFromIndexTx } from "@/api/lib/legal-search/case-law-search-index";
import { recordCorpusWithdrawalAuditEvent } from "@/api/lib/legal-search/corpus-index-job-audit";
import {
  lockActiveCorpusProjectionSourceTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import type { ActiveCorpusProjectionSourceLock } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { recordRefusedAbsorptionHoldTx } from "@/api/lib/legal-search/withdrawal-hold-store";
import type { FailureTag } from "@/api/lib/observability/failure-tags.gen";
import { logger } from "@/api/lib/observability/logger";

type WithholdSupplementRowOptions = StandingSupplement & {
  /** The row's projection fence, taken before its row lock. */
  sourceLock: ActiveCorpusProjectionSourceLock | null;
  /** The failure that left the row standing; null when none did. */
  tag: FailureTag | null;
};

/**
 * Withdraw and unpublish one standing row, record its hold, and take it out
 * of the search documents, all in the caller's transaction: no later step is
 * left that a failure could lose. The caller holds the row with its citation
 * neighbours (`lockCaseLawDecisionRowsForRemoval`) and, before it, the row's
 * projection fence.
 */
const withholdSupplementRowTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  { rowId, judgmentId, sourceLock, tag }: WithholdSupplementRowOptions,
): Promise<void> => {
  const since = await withdrawKeepingDocumentTx(tx, rowId);
  await recordRefusedAbsorptionHoldTx(tx, {
    decisionId: rowId,
    judgmentId,
    since,
    tag,
    now: new Date(),
  });
  if (sourceLock !== null) {
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock: sourceLock,
      subject: { family: "case_law", entityId: rowId },
    });
  }
  await recordCorpusWithdrawalAuditEvent(tx, {
    decisionId: rowId,
    reason: `a supplement of redacted decision ${judgmentId} stands beside it; withheld, its document kept`,
  });
  await removeDecisionFromIndexTx(tx, rowId);
  await runDecisionWriteExtension(tx, rowId);
};

/** Emitted when a decision takes no more rows, with the row it refused. */
const SUPPLEMENT_ABSORB_REFUSED =
  "case_law.ingestion.supplement_absorb_refused";

/**
 * Settle the row a refused absorption leaves standing: it is withheld when a
 * decision it would have ended up in is redacted, and stays public when none
 * is. Under the citation graph, which every redaction holds too: one that
 * came first is seen here, and one that comes later finds the row standing.
 */
export const settleRefusedSupplement = async ({
  scopedDb,
  rowId,
  judgmentId,
  observationOrder,
  tag,
}: StandingSupplement & {
  scopedDb: ScopedDb;
  /** The observation the refused absorption wrote as. */
  observationOrder: bigint;
  tag: FailureTag;
}): Promise<void> => {
  const withheld = await runExclusiveCitationGraphTransaction(
    scopedDb,
    async (tx) => {
      if (!(await absorptionMeetsRedaction(tx, judgmentId))) {
        return false;
      }
      const sourceLock = await lockActiveCorpusProjectionSourceTx(tx, {
        family: "case_law",
        entityId: rowId,
      });
      await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: [rowId] });
      if (!(await supplementRowStands(tx, rowId, observationOrder))) {
        return false;
      }
      await withholdSupplementRowTx(tx, { rowId, judgmentId, sourceLock, tag });
      return true;
    },
  );
  logger.warn(SUPPLEMENT_ABSORB_REFUSED, {
    decisionId: rowId,
    judgmentId,
    absorbedRowsMax: DECISION_ABSORBED_ROWS_MAX,
    withheld,
  });
};

/**
 * Withhold the supplements that stand beside decisions a redaction takes
 * down, in the redaction's transaction and under the locks it took for them
 * too. A row with no fence went before it was taken: nothing stands there.
 */
export const withholdStandingSupplementsTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  standing: readonly StandingSupplement[],
  sourceLocks: ReadonlyMap<
    SafeId<"caseLawDecision">,
    ActiveCorpusProjectionSourceLock | null
  >,
): Promise<void> => {
  for (const { rowId, judgmentId } of standing) {
    const sourceLock = sourceLocks.get(rowId);
    if (sourceLock === undefined) {
      continue;
    }
    // db-await-in-loop: one row's withholding writes at a time on a transaction, bounded by STANDING_SUPPLEMENTS_PER_DECISION_MAX
    await withholdSupplementRowTx(tx, {
      rowId,
      judgmentId,
      sourceLock,
      tag: null,
    });
  }
};
