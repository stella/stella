import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { createCitationAuthoritySweep } from "@/api/lib/case-law/citation-authority";
import { logger } from "@/api/lib/observability/logger";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";

type CitationAuthoritySweepRuntimeOptions = {
  /** Decisions in the first batch; the governor sizes the ones after it. */
  initialSize: number;
  /** How long after a pass began the next one is due. */
  intervalMs: number;
};

/**
 * The citation-authority sweep on the ingestion role, admitted batch by batch
 * by the shared load governor with the deferrable floors the scheduler
 * backfills use.
 */
export const createCitationAuthoritySweepRuntime = (
  db: IngestionScopedDb,
  { initialSize, intervalMs }: CitationAuthoritySweepRuntimeOptions,
) => {
  const config = schedulerBackfillConfig();
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: db },
    tableName: "case_law_decisions",
    config,
    clock,
    warn: logger.warn,
  });
  return createCitationAuthoritySweep({
    runBatch: async (work) => await db(work),
    readVerdict: async () => await readVerdict(),
    config,
    initialSize,
    intervalMs,
    clock,
  });
};
