import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import { caseLawPopulationSeedState } from "@/api/db/schema";
import { CASE_LAW_POPULATION_SEED_REPAIR_NAME } from "@/api/lib/case-law/population-count-limits";
import {
  caseLawPopulationSeedBatchSize,
  readCaseLawPopulationSeedBatch,
} from "@/api/lib/case-law/population-seed-batch";
import { executedRows } from "@/api/lib/db/executed-rows";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import { createCaseLawCountSeedTask } from "./case-law-count-seed";

export const SEED_CASE_LAW_POPULATION_COUNTS_TASK =
  "caseLaw.seedPopulationCounts" as const;

/**
 * Startup admits the population seed pending under any release, so the seed
 * cannot depend on a migrate run surviving long enough to finish it. This
 * owner resumes the online repair's own checkpoint (same runtime name, same
 * batch bounds, same heavy-work slot) in load-governed, bounded runs until
 * the seed reports complete; afterwards each run is one primary-key read.
 */
export const createCaseLawPopulationSeedTask = (
  options?: Parameters<typeof createCaseLawCountSeedTask>[1],
) =>
  createCaseLawCountSeedTask(
    {
      repairName: CASE_LAW_POPULATION_SEED_REPAIR_NAME,
      tableName: "case_law_decisions",
      isComplete: async (db) => {
        const [state] = await db
          .select({ phase: caseLawPopulationSeedState.phase })
          .from(caseLawPopulationSeedState)
          .where(eq(caseLawPopulationSeedState.slot, 0));
        return state
          ? state.phase === "complete"
          : panic("Case-law population seed state is missing");
      },
      seedBatch: async ({ tx, size, runId }) => {
        const batch = readCaseLawPopulationSeedBatch(
          executedRows(
            await tx.execute(
              sql`SELECT cursor, processed, done FROM public.seed_case_law_population_counts(${caseLawPopulationSeedBatchSize(size)})`,
            ),
          ).at(0),
        );
        await recordSystemAudit(tx, "system:case-law-population-seed", {
          subject: runId,
          counts: { projectedDecisions: batch.value },
        });
        return batch;
      },
      events: {
        seeded: "scheduler.case_law_population_seeded",
        held: "scheduler.case_law_population_seed_held",
        complete: "scheduler.case_law_population_seed_complete",
        projected: "caseLawPopulation.projected",
        failure: "Case-law population seed failed",
      },
    },
    options,
  );

export const seedCaseLawPopulationCountsTask =
  createCaseLawPopulationSeedTask();
