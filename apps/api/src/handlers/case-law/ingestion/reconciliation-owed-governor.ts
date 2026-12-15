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
import type { SafeId } from "@/api/lib/branded-types";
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
 *
 * It also remembers which sources a hold stopped, listing or owed batch,
 * until a turn of their own reaches their walk: no hold expires a walk
 * (`reconciliationWalkExpired`). One entry per source at most.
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
  const heldSources = new Set<SafeId<"caseLawSource">>();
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
  const admitted = async (
    sourceId: SafeId<"caseLawSource">,
    lastDurationMs: number | null,
  ) => {
    const decision = holding(clock())
      ? undefined
      : await decide(lastDurationMs);
    if (decision?.action === "run") {
      return decision;
    }
    heldSources.add(sourceId);
    return undefined;
  };
  return {
    admitOwedBatch: async ({ lastBatchMs, sourceId }) => {
      const decision = await admitted(sourceId, lastBatchMs);
      return decision === undefined
        ? { type: "hold" }
        : { type: "run", gapMs: decision.sleepMs };
    },
    listingAdmission: {
      holding,
      holdsTurn: (sourceId, nowMs) => {
        if (!holding(nowMs)) {
          return false;
        }
        heldSources.add(sourceId);
        return true;
      },
      admit: async (sourceId) =>
        (await admitted(sourceId, null)) === undefined ? "hold" : "run",
      heldSource: (sourceId) => heldSources.has(sourceId),
      releaseSource: (sourceId) => {
        heldSources.delete(sourceId);
      },
      expiryHolds: async () => {
        if (!holding(clock())) {
          await decide(null);
        }
        return {
          holding: holding(clock()),
          heldSourceIds: [...heldSources],
        };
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
