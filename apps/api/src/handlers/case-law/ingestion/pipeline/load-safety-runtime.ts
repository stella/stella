/** Builders only the guarded manual load uses; the pipeline never imports them. */
import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import {
  type CaseLawFreeStorageFloor,
  type CaseLawLoadGovernor,
  createCachedCaseLawFreeStorageFloor,
  createCaseLawLoadGovernor,
  GIBIBYTE_BYTES,
} from "@/api/handlers/case-law/ingestion/pipeline/load-safety";
import { createRdsFreeStorageReader } from "@/api/lib/db/ebs-balance-reader";
import { logger } from "@/api/lib/observability/logger";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";

/**
 * Build a fail-closed, one-minute-cached free-storage floor from configured
 * GiB and RDS instance identifier. If no instance identifier is configured,
 * every check returns `unavailable: "unconfigured"` rather than bypassing it.
 */
export const createCaseLawFreeStorageFloorFromEnv = ({
  minFreeGib,
  instanceIdentifier,
  clock,
}: {
  minFreeGib: number;
  instanceIdentifier: string | undefined;
  clock?: () => number;
}): CaseLawFreeStorageFloor => {
  const minFreeBytes = Math.ceil(minFreeGib * GIBIBYTE_BYTES);
  const trimmed = instanceIdentifier?.trim() ?? "";
  if (trimmed === "") {
    return createCachedCaseLawFreeStorageFloor({
      minFreeBytes,
      ...(clock === undefined ? {} : { clock }),
      readFreeStorage: async () =>
        await Promise.resolve({
          type: "unavailable",
          reason: "unconfigured",
        }),
    });
  }
  const read = createRdsFreeStorageReader(trimmed, undefined, clock);
  return createCachedCaseLawFreeStorageFloor({
    minFreeBytes,
    ...(clock === undefined ? {} : { clock }),
    readFreeStorage: async () => await read(),
  });
};

/** Build the manual-mode load governor against `case_law_decisions` indicators. */
export const createCaseLawLoadGovernorFromDb = (
  scopedDb: IngestionScopedDb,
): CaseLawLoadGovernor => {
  const config = schedulerBackfillConfig();
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: scopedDb },
    tableName: "case_law_decisions",
    config,
    clock,
    warn: logger.warn,
  });
  return createCaseLawLoadGovernor({
    readVerdict: async () => await readVerdict(),
    config,
    clock,
  });
};
