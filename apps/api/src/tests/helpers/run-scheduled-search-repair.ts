import type { rootDb } from "@/api/db/root";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  REPAIR_SEARCH_PROJECTIONS_TASK,
  repairSearchProjections,
} from "@/api/lib/scheduler/tasks/search-projection-repair";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";

const DUE_AT = new Date("2026-12-24T00:00:00Z");

/** One run of the scheduled search repair, over every mark `db` holds. */
export const runScheduledSearchRepair = async (
  db: typeof rootDb,
): Promise<void> => {
  await repairSearchProjections({
    db,
    dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
    job: createLeasedSchedulerJobFixture({
      id: "test.search-repair",
      task: REPAIR_SEARCH_PROJECTIONS_TASK,
      nextRunAt: DUE_AT,
    }),
    logger,
    payload: null,
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => undefined,
    signal: new AbortController().signal,
  });
};
