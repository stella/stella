import { decideStart } from "@stll/db-load-gate/health";
import type { HealthConfig, Verdict } from "@stll/db-load-gate/health";

import { loadGateHealthConfig } from "@/api/env-online-index";
import {
  canStartCyclePage,
  reserveCycleBudget,
} from "@/api/lib/legal-search/cycle-deadline";
import type { CycleDeadline } from "@/api/lib/legal-search/cycle-deadline";

/** 120 seconds of statement time plus 10 seconds for cancellation and settlement. */
export const SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS = 130_000;

type SourceStoredTotalAdmissionOptions = {
  readVerdict: (request: SourceStoredTotalAdmissionRequest) => Promise<Verdict>;
  config?: HealthConfig;
};
type SourceStoredTotalAdmissionRequest = {
  deadline: CycleDeadline;
  phase?: "reserve" | "start";
};

/**
 * A count admitted; held because the load verdict says wait; unknown because
 * the load could not be read; or out of time because the cycle has no budget
 * left for the count.
 */
export type SourceStoredTotalAdmission =
  "granted" | "held" | "unknown" | "out_of_time";

/** Recheck load and commit the operation's full budget before the exact count. */
export const createSourceStoredTotalAdmission = ({
  readVerdict,
  config = loadGateHealthConfig(),
}: SourceStoredTotalAdmissionOptions) => {
  const admittedCycles = new WeakSet<CycleDeadline>();
  // One count per cycle: a cycle that already admitted one has spent the
  // budget it keeps for counts, and a start needs the reservation it made.
  const hasTime = (
    deadline: CycleDeadline,
    phase: "reserve" | "start",
  ): boolean =>
    phase === "start"
      ? admittedCycles.has(deadline) && canStartCyclePage(deadline, 0)
      : !admittedCycles.has(deadline) &&
        canStartCyclePage(deadline, SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS);
  return async ({
    deadline,
    phase = "reserve",
  }: SourceStoredTotalAdmissionRequest): Promise<SourceStoredTotalAdmission> => {
    if (!hasTime(deadline, phase)) {
      return "out_of_time";
    }
    const verdict = await readVerdict({ deadline, phase });
    // The read spends cycle time: a verdict that comes back after the time
    // ran short is out of time, whatever it says.
    if (!hasTime(deadline, phase)) {
      return "out_of_time";
    }
    if (verdict.kind === "unknown") {
      return "unknown";
    }
    if (decideStart(verdict, "backfill_batch", config).decision === "wait") {
      return "held";
    }
    if (
      phase === "reserve" &&
      !reserveCycleBudget(deadline, SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS)
    ) {
      return "out_of_time";
    }
    admittedCycles.add(deadline);
    return "granted";
  };
};
