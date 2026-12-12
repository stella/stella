import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { isUuid } from "@stll/uuid-codec";

import {
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { schedulerJobs } from "@/api/db/schema";
import { settleAbsorptionHold } from "@/api/handlers/case-law/ingestion/supplement-absorption-retry";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { selectDueAbsorptionHolds } from "@/api/lib/legal-search/withdrawal-hold-store";
import { brandPersistedCaseLawWithdrawalHoldId } from "@/api/lib/safe-id-boundaries";
import {
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import {
  schedulerFailureCause,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";

export const RECONCILE_ABSORPTION_HOLDS_TASK =
  "caseLaw.reconcileAbsorptionHolds" as const;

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
  async ({ db, job, payload, signal, scheduleContinuation, dueAt }) => {
    const cursor = payload?.["cursor"] ?? null;
    if (cursor !== null && (typeof cursor !== "string" || !isUuid(cursor))) {
      return panic("Absorption hold cursor requires a hold UUID");
    }
    const runtime = createRuntime({
      slotPriority: { kind: "backfill" },
      db,
      name: SCHEDULER_BACKFILL_IDS.absorptionHolds,
      tableName: "case_law_withdrawal_holds",
      initialSize: 1,
      config: { ...schedulerBackfillConfig(), minSize: 1, maxSize: 1 },
    });
    const settled = await Result.tryPromise({
      try: async () => {
        try {
          return await runtime.step<boolean>(async ({ tx, size }) => {
            signal.throwIfAborted();
            const scopedDb = database ?? getCaseLawIngestionDb();
            const now = dueAt.claimedAtDate();
            const holds = await selectDueAbsorptionHolds({
              scopedDb,
              now,
              after:
                cursor === null
                  ? null
                  : brandPersistedCaseLawWithdrawalHoldId(cursor),
              limit: size,
            });
            const hold = holds.at(0);
            if (hold !== undefined) {
              await settle({ scopedDb, hold, now });
            }
            // audit: skip - lease-fenced scheduler progress; each hold records its own retry.
            await tx
              .update(schedulerJobs)
              .set({ payload: { cursor: hold?.id ?? null } })
              .where(
                and(
                  eq(schedulerJobs.id, job.id),
                  eq(
                    schedulerJobs.lockedBy,
                    job.lockedBy ??
                      panic("Absorption hold pass requires a scheduler lease"),
                  ),
                ),
              );
            return { cursor: null, done: true, value: hold !== undefined };
          });
        } finally {
          await runtime.close();
        }
      },
      catch: (cause) => cause,
    });
    if (settled.isErr()) {
      if (settled.error instanceof BackfillHeldError) {
        return Result.ok();
      }
      return Result.err(
        new SchedulerTaskFailure({
          message: "Absorption hold retry pass failed",
          cause: schedulerFailureCause(settled.error),
        }),
      );
    }
    if (settled.value.value) {
      scheduleContinuation(new Date(dueAt.claimedAtDate().getTime() + 1000));
    }
    return Result.ok();
  };

export const reconcileAbsorptionHoldsTask =
  createReconcileAbsorptionHoldsTask();
