/**
 * The shared load governor for reconciliation's database work: one verdict
 * before a walk reads anything, one before every owed-item batch, a gap
 * between batches that follows the database's health, and a hold that lasts
 * a growing, bounded time and is answered from memory until it ends.
 */
import { initialBatchState, nextBatch } from "@stll/db-load-gate/health";
import type { HealthConfig, Verdict } from "@stll/db-load-gate/health";
import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import type {
  AdmitOwedBatch,
  ListingAdmission,
} from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { logger } from "@/api/lib/observability/logger";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";

export type ReconciliationLoadGovernor = {
  admitOwedBatch: AdmitOwedBatch;
  listingAdmission: ListingAdmission;
};

/**
 * Admit reconciliation's database work by the governor's verdict. The batch
 * size is the engine's own byte and row bound; the governor decides only
 * whether work runs and how long to wait. While a hold lasts (its end grows
 * with each hold in a row, up to the configured cap) every question is
 * answered from memory, so a held source costs the database nothing. Its
 * state lives with the process, like every other governed loop.
 */
export const createReconciliationLoadGovernor = ({
  readVerdict,
  config,
  clock,
}: {
  readVerdict: () => Promise<Verdict>;
  config: HealthConfig;
  clock: () => number;
}): ReconciliationLoadGovernor => {
  let state = initialBatchState(config);
  const holding = (nowMs: number) =>
    state.holdUntil !== null && nowMs < state.holdUntil;
  const decide = async (lastDurationMs: number | null) => {
    const decision = nextBatch({
      state,
      verdict: await readVerdict(),
      lastDurationMs,
      config,
      clock,
    });
    state = decision.state;
    return decision;
  };
  const heldSince = new Map<string, number>();
  return {
    admitOwedBatch: async ({ lastBatchMs }) => {
      if (holding(clock())) {
        return { type: "hold" };
      }
      const decision = await decide(lastBatchMs);
      return decision.action === "run"
        ? { type: "run", gapMs: decision.sleepMs }
        : { type: "hold" };
    },
    listingAdmission: {
      holding,
      admit: async () => {
        if (holding(clock())) {
          return "hold";
        }
        return (await decide(null)).action === "run" ? "run" : "hold";
      },
      takeHeldTime: (sourceId, nowMs, minStepMs) => {
        const since = heldSince.get(sourceId);
        if (since === undefined) {
          heldSince.set(sourceId, nowMs);
          return 0;
        }
        const elapsed = nowMs - since;
        if (elapsed <= 0 || elapsed < minStepMs) {
          return 0;
        }
        heldSince.set(sourceId, nowMs);
        return elapsed;
      },
      releaseHeldTime: (sourceId) => {
        heldSince.delete(sourceId);
      },
    },
  };
};

/** The governor on the ingestion role, with the scheduler backfills' floors. */
export const createReconciliationLoadGovernorRuntime = (
  db: IngestionScopedDb,
): ReconciliationLoadGovernor => {
  const config = schedulerBackfillConfig();
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: db },
    tableName: "case_law_reconciliation_items",
    config,
    clock,
    warn: logger.warn,
  });
  return createReconciliationLoadGovernor({
    readVerdict: async () => await readVerdict(),
    config,
    clock,
  });
};
