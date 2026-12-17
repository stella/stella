/**
 * The retry of an absorption a stopped run left pending: its hold, written
 * with the mark (`supplement-absorption.ts`), is worked here by the scheduled
 * task `caseLaw.reconcileAbsorptionHolds`. Kept apart from the absorption so
 * the ingestion pipeline that absorbs does not import the replay lease.
 */
import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions, caseLawDecisionSupplements } from "@/api/db/schema";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { runWithReplayLease } from "@/api/handlers/case-law/ingestion/replay";
import {
  absorbStandaloneSupplementRow,
  DecisionAbsorptionFullError,
} from "@/api/handlers/case-law/ingestion/supplement-absorption";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  deferWithdrawalHoldTx,
  markAbsorptionHoldRefusedTx,
  releaseEndedWithdrawalHoldTx,
} from "@/api/lib/legal-search/withdrawal-hold-store";
import type { WithdrawalHold } from "@/api/lib/legal-search/withdrawal-hold-store";

/** How long a retry waits for a crawl to release the source's lease. */
const ABSORPTION_HOLD_LEASE_WAIT_MS = 30 * 1000;

export type SettleAbsorptionHoldOutcome =
  /** The row is no longer withdrawn at the hold's instant; the hold is gone. */
  | { type: "released" }
  /** The absorption completed over the hold's instant. */
  | { type: "absorbed" }
  /** The decision takes no more rows; the hold is settled with the tag. */
  | { type: "refused"; tag: DecisionAbsorptionFullError["_tag"] }
  /** Not now; the hold's retry is scheduled again with the reason. */
  | { type: "deferred"; reason: string };

type SettleAbsorptionHoldOptions = {
  scopedDb: ScopedDb;
  hold: WithdrawalHold;
  now: Date;
  /** Test seam; how long to wait for the source's ingestion lease. */
  leaseWaitMs?: number;
  /** Test seam; production absorbs through this module. */
  absorb?: typeof absorbStandaloneSupplementRow;
};

/**
 * Work an absorption hold that a stopped run left pending (`superseded`
 * after its mark, a raw delete that failed, a crash): finish the absorption
 * into the judgment the supplement is placed in now, under the source's
 * ingestion lease and a fresh observation of the source. A supplement placed
 * in no judgment is written as a decision again by its own next placement,
 * which ends the withdrawal (`absorptionWithdrawalEnd`); until then the hold
 * waits, counted. A decision that takes no more rows settles the hold as
 * refused: no later run of this retry would find a place for it.
 */
export const settleAbsorptionHold = async ({
  scopedDb,
  hold,
  now,
  leaseWaitMs = ABSORPTION_HOLD_LEASE_WAIT_MS,
  absorb = absorbStandaloneSupplementRow,
}: SettleAbsorptionHoldOptions): Promise<SettleAbsorptionHoldOutcome> => {
  const current = await scopedDb(async (tx) => {
    const row = (
      await tx
        .select({
          withdrawn: timestampCasToken(caseLawDecisions.textWithdrawnAt),
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, hold.decisionId))
        .limit(1)
    ).at(0);
    const placement =
      row?.sourceDocumentId === null || row === undefined
        ? undefined
        : (
            await tx
              .select({
                judgmentId: caseLawDecisionSupplements.decisionId,
                kind: caseLawDecisionSupplements.kind,
              })
              .from(caseLawDecisionSupplements)
              .where(
                and(
                  eq(caseLawDecisionSupplements.sourceId, hold.sourceId),
                  eq(
                    caseLawDecisionSupplements.sourceDocumentId,
                    row.sourceDocumentId,
                  ),
                ),
              )
              .limit(1)
          ).at(0);
    return { row, placement };
  });
  const defer = async (
    reason: string,
  ): Promise<SettleAbsorptionHoldOutcome> => {
    await scopedDb(
      async (tx) =>
        await deferWithdrawalHoldTx(tx, hold, { now, error: reason }),
    );
    return { type: "deferred", reason };
  };
  const { row, placement } = current;
  if (row === undefined || row.withdrawn !== hold.since) {
    const released = await scopedDb(
      async (tx) => await releaseEndedWithdrawalHoldTx(tx, hold),
    );
    return released
      ? { type: "released" }
      : await defer("the row is withdrawn at the hold's instant again");
  }
  const judgmentId = placement?.judgmentId ?? null;
  if (
    row.sourceDocumentId === null ||
    placement === undefined ||
    judgmentId === null
  ) {
    return await defer(
      "the supplement is placed in no judgment; its next placement writes the row",
    );
  }
  const { sourceDocumentId } = row;
  const acquisition = await runWithReplayLease({
    run: async () =>
      await withCaseLawSourceIngestionLease(
        { scopedDb, sourceId: hold.sourceId },
        async (lease) =>
          await Result.tryPromise({
            try: async () => {
              const observationOrder = await allocateSourceObservationOrder({
                leaseToken: lease.leaseToken,
                scopedDb,
                sourceId: hold.sourceId,
              });
              await lease.beforeDatabaseMark();
              return await absorb({
                scopedDb,
                sourceId: hold.sourceId,
                kind: placement.kind,
                sourceDocumentId,
                judgmentId,
                observationOrder,
              });
            },
            catch: (cause) => cause,
          }),
      ),
    waitBudgetMs: leaseWaitMs,
  });
  if (acquisition.type === "unavailable") {
    return await defer("the source's ingestion lease is held");
  }
  const settled = acquisition.value;
  if (Result.isError(settled)) {
    return await defer(
      settled.error instanceof Error
        ? settled.error.message
        : "the absorption failed",
    );
  }
  const absorbed = settled.value;
  if (Result.isError(absorbed)) {
    const { error } = absorbed;
    if (DecisionAbsorptionFullError.is(error)) {
      await scopedDb(
        async (tx) => await markAbsorptionHoldRefusedTx(tx, hold, error._tag),
      );
      return { type: "refused", tag: error._tag };
    }
    return await defer(error.message);
  }
  return absorbed.value.type === "absorbed"
    ? { type: "absorbed" }
    : await defer(`the absorption ended ${absorbed.value.type}`);
};
