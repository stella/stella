import * as maintenanceEntries from "@/api/db/online-maintenance-entries.gen";
import { envDbLoadGate } from "@/api/env-db-load-gate";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { resolveEbsConfiguration } from "@/api/lib/db/ebs-signal-reader";
import {
  caseLawRedistributionUnlistedInvariant,
  caseLawRedistributionWithheldListedInvariant,
  type RedistributionInvariantDb,
} from "@/api/lib/observability/data-invariants/case-law-redistribution";
import { productionDataInvariants } from "@/api/lib/observability/data-invariants/catalog";
import { databaseMaintenanceOwedInvariant } from "@/api/lib/observability/data-invariants/database-maintenance-owed";
import {
  DATA_INVARIANT_ID,
  type DataInvariantOutcome,
  runDataInvariants,
} from "@/api/lib/observability/data-invariants/invariant";
import { schedulerParkedJobsInvariant } from "@/api/lib/observability/data-invariants/scheduler-parked-jobs";
import type { SchedulerTask } from "@/api/lib/scheduler/types";

export const CHECK_DATA_INVARIANTS_TASK =
  "observability.checkDataInvariants" as const;

/**
 * Evaluate every data invariant and publish each verdict. Read-only: a
 * violated invariant is reported, never repaired here, so a run never fails
 * because the data it judges is wrong.
 */
export const checkDataInvariants: SchedulerTask = async ({
  db,
  dueAt,
  logger,
  signal,
}) => {
  // The system connection, one transaction per check: counts per source,
  // no row content.
  const systemDb: RedistributionInvariantDb = async (read) =>
    await withAggregateTransaction(db, async (tx) => await read(tx));
  const systemInvariants = {
    [DATA_INVARIANT_ID.caseLawRedistributionUnlisted]:
      caseLawRedistributionUnlistedInvariant({ db: systemDb }),
    [DATA_INVARIANT_ID.caseLawRedistributionWithheldListed]:
      caseLawRedistributionWithheldListedInvariant({ db: systemDb }),
    [DATA_INVARIANT_ID.schedulerParkedJobs]: schedulerParkedJobsInvariant({
      db: systemDb,
    }),
    [DATA_INVARIANT_ID.databaseMaintenanceOwed]:
      databaseMaintenanceOwedInvariant({
        db: systemDb,
        // The launcher runs a unit only against a managed instance, so no
        // other deployment owes one. The maintenance index alone: the full
        // registry reaches every feature's entries.
        entries:
          resolveEbsConfiguration(envDbLoadGate).type === "enabled"
            ? Object.values(maintenanceEntries)
            : [],
      }),
  };
  const reports = await runDataInvariants(
    productionDataInvariants(db, systemInvariants),
    { now: dueAt.claimedAtDate(), signal },
  );
  const count = (status: DataInvariantOutcome["status"]) =>
    reports.filter(({ outcome }) => outcome.status === status).length;
  logger.info("scheduler.data_invariants_checked", {
    "dataInvariants.held": count("held"),
    "dataInvariants.violated": count("violated"),
    "dataInvariants.skipped": count("skipped"),
    "dataInvariants.errored": count("errored"),
  });
};
