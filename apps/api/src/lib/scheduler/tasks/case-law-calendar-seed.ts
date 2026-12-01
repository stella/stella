import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import { caseLawCalendarSeedState } from "@/api/db/schema";
import {
  caseLawPopulationSeedBatchSize,
  readCaseLawPopulationSeedBatch,
} from "@/api/lib/case-law/population-seed-batch";
import { executedRows } from "@/api/lib/db/executed-rows";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import { createCaseLawCountSeedTask } from "./case-law-count-seed";

export const SEED_CASE_LAW_CALENDAR_COUNTS_TASK =
  "caseLaw.seedCalendarCounts" as const;

/**
 * Projects every published decision written before the calendar triggers
 * existed, in load-governed bounded runs. A batch only inserts projections,
 * so a decision a writer projected first is never counted twice, and it folds
 * the deltas it emitted before it commits. It is governed on the decisions it
 * locks, as other decision maintenance is, so the maintenance admission holds
 * it whenever the population or calendar queue is above its high water.
 */
export const createCaseLawCalendarSeedTask = (
  options?: Parameters<typeof createCaseLawCountSeedTask>[1],
) =>
  createCaseLawCountSeedTask(
    {
      repairName: SCHEDULER_BACKFILL_IDS.calendarSeed,
      tableName: "case_law_decisions",
      isComplete: async (db) => {
        const [state] = await db
          .select({ phase: caseLawCalendarSeedState.phase })
          .from(caseLawCalendarSeedState)
          .where(eq(caseLawCalendarSeedState.slot, 0));
        return state
          ? state.phase === "complete"
          : panic("Case-law calendar seed state is missing");
      },
      seedBatch: async ({ tx, size, runId }) => {
        const batch = readCaseLawPopulationSeedBatch(
          executedRows(
            await tx.execute(
              sql`SELECT cursor, processed, done FROM public.seed_case_law_calendar_counts(${caseLawPopulationSeedBatchSize(size)})`,
            ),
          ).at(0),
        );
        await recordSystemAudit(tx, "system:case-law-calendar-seed", {
          subject: runId,
          counts: { projectedDecisions: batch.value },
        });
        return batch;
      },
      events: {
        seeded: "scheduler.case_law_calendar_seeded",
        held: "scheduler.case_law_calendar_seed_held",
        complete: "scheduler.case_law_calendar_seed_complete",
        projected: "caseLawCalendar.projected",
        failure: "Case-law calendar seed failed",
      },
    },
    options,
  );

export const seedCaseLawCalendarCountsTask = createCaseLawCalendarSeedTask();
