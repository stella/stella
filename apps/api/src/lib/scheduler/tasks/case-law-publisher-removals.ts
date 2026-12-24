import { panic, Result } from "better-result";

import type { RegisteredPublisherGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { isUuid } from "@stll/uuid-codec";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { reconcilePublisherRemovals } from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { selectDueErasureSources } from "@/api/lib/legal-search/removal-reconciliation-store";
import { brandPersistedCaseLawSourceId } from "@/api/lib/safe-id-boundaries";
import {
  SCHEDULER_BACKFILL_IDS,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import { workGovernedDueRow } from "@/api/lib/scheduler/governed-due-row";
import {
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";

export const RECONCILE_PUBLISHER_REMOVALS_TASK =
  "caseLaw.reconcilePublisherRemovals" as const;

/** A source-scoped task; registration creates no schedule or source configuration. */
export const createReconcilePublisherRemovalsTask =
  ({
    publisherGate,
  }: {
    publisherGate: RegisteredPublisherGate;
  }): SchedulerTask =>
  async ({ payload, signal, scheduleContinuation, logger, dueAt }) => {
    const sourceId = payload?.["sourceId"];
    if (typeof sourceId !== "string" || !isUuid(sourceId)) {
      panic("Publisher removal task requires a source UUID");
    }
    const result = await reconcilePublisherRemovals({
      publisherGate,
      scopedDb: getCaseLawIngestionDb(),
      sourceId: brandPersistedCaseLawSourceId(sourceId),
      signal,
    });
    if (result.isErr()) {
      return Result.err(
        new SchedulerTaskFailure({
          message: "Publisher removal sweep did not complete",
          cause: result.error,
        }),
      );
    }
    logger.info("scheduler.publisher_removals", {
      outcome: result.value.type,
      checked: result.value.checked,
      retried: result.value.retried,
    });
    if (result.value.type === "budget" || result.value.type === "contended") {
      scheduleContinuation(new Date(dueAt.claimedAtDate().getTime() + 1000));
    }
    if (
      result.value.type !== "budget" &&
      result.value.type !== "contended" &&
      result.value.nextRetryAt !== null
    ) {
      scheduleContinuation(result.value.nextRetryAt);
    }
    return Result.ok();
  };

export const RECONCILE_CLAIMED_ERASURES_TASK =
  "caseLaw.reconcileClaimedErasures" as const;

type ClaimedErasureTaskOptions = {
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
  createRuntime?: typeof createScriptBackfillRuntime;
  scopedDb?: ScopedDb;
  reconcile?: typeof reconcilePublisherRemovals;
};

/** One admitted source page per run, independent of publisher discovery configuration. */
export const createReconcileClaimedErasuresTask =
  ({
    publisherGate,
    createRuntime = createScriptBackfillRuntime,
    scopedDb: database,
    reconcile = reconcilePublisherRemovals,
  }: ClaimedErasureTaskOptions): SchedulerTask =>
  async (context) => {
    const scopedDb = database ?? getCaseLawIngestionDb();
    return await workGovernedDueRow({
      context,
      runtime: createRuntime({
        slotPriority: { kind: "backfill" },
        db: context.db,
        name: SCHEDULER_BACKFILL_IDS.claimedErasures,
        tableName: "case_law_removal_reconciliation_items",
        initialSize: 1,
        config: { ...schedulerBackfillConfig(), minSize: 1, maxSize: 1 },
      }),
      brandId: brandPersistedCaseLawSourceId,
      readDue: async ({ after, limit }) =>
        await selectDueErasureSources({
          scopedDb,
          after,
          now: context.dueAt.claimedAtDate(),
          limit,
        }),
      attempt: async ({ id: sourceId }) => {
        const reconciled = await reconcile({
          publisherGate,
          scopedDb,
          sourceId,
          signal: context.signal,
          mode: "claimed-erasures",
        });
        if (Result.isError(reconciled)) {
          return { type: "failed", error: reconciled.error };
        }
        const { nextRetryAt, retried } = reconciled.value;
        // With nothing retried, another run at once would get no further.
        return { type: "worked", nextDueAt: retried > 0 ? nextRetryAt : null };
      },
      failureMessage: "Claimed erasure retry did not complete",
    });
  };
