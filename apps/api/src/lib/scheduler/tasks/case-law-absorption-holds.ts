import { Result } from "better-result";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { settleAbsorptionHold } from "@/api/handlers/case-law/ingestion/supplement-absorption-retry";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { errorTag } from "@/api/lib/errors/error-tag";
import {
  deferWithdrawalHoldTx,
  selectDueAbsorptionHolds,
} from "@/api/lib/legal-search/withdrawal-hold-store";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { brandPersistedCaseLawWithdrawalHoldId } from "@/api/lib/safe-id-boundaries";
import {
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import { workGovernedDueRow } from "@/api/lib/scheduler/governed-due-row";
import type { SchedulerTask } from "@/api/lib/scheduler/types";

export const RECONCILE_ABSORPTION_HOLDS_TASK =
  "caseLaw.reconcileAbsorptionHolds" as const;

const holdDeferralFailed = failureSink({
  event: "case_law.absorption_hold_deferral_failed",
  expected: [],
});

type AbsorptionHoldTaskOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  scopedDb?: ScopedDb;
  settle?: typeof settleAbsorptionHold;
};

/**
 * One due absorption hold per run (`settleAbsorptionHold`): the retry of an
 * absorption a stopped run left pending, which survives the run that wrote
 * the hold.
 */
export const createReconcileAbsorptionHoldsTask =
  ({
    createRuntime = createScriptBackfillRuntime,
    scopedDb: database,
    settle = settleAbsorptionHold,
  }: AbsorptionHoldTaskOptions = {}): SchedulerTask =>
  async (context) => {
    const scopedDb = database ?? getCaseLawIngestionDb();
    const now = context.dueAt.claimedAtDate();
    return await workGovernedDueRow({
      context,
      runtime: createRuntime({
        slotPriority: { kind: "backfill" },
        db: context.db,
        name: SCHEDULER_BACKFILL_IDS.absorptionHolds,
        tableName: "case_law_withdrawal_holds",
        initialSize: 1,
        config: { ...schedulerBackfillConfig(), minSize: 1, maxSize: 1 },
      }),
      brandId: brandPersistedCaseLawWithdrawalHoldId,
      readDue: async ({ after, limit }) =>
        await selectDueAbsorptionHolds({ scopedDb, now, after, limit }),
      attempt: async (hold) => {
        const settled = await Result.tryPromise({
          try: async () => await settle({ scopedDb, hold, now }),
          catch: (cause) => cause,
        });
        if (Result.isOk(settled)) {
          return settled.value.type === "deferred"
            ? { type: "moved-back" }
            : { type: "worked", nextDueAt: null };
        }
        const deferred = await Result.tryPromise({
          try: async () =>
            await scopedDb(
              async (tx) =>
                await deferWithdrawalHoldTx(tx, hold, {
                  now,
                  error: errorTag(settled.error),
                }),
            ),
          catch: (cause) => cause,
        });
        if (Result.isError(deferred)) {
          observeFailure(deferred.error, {
            sink: holdDeferralFailed,
            ctx: { decisionId: hold.decisionId },
          });
        }
        return { type: "failed", error: settled.error };
      },
      failureMessage: "Absorption hold retry did not complete",
    });
  };

export const reconcileAbsorptionHoldsTask =
  createReconcileAbsorptionHoldsTask();
