import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import {
  caseLawRedistributionUnlistedInvariant,
  caseLawRedistributionWithheldListedInvariant,
  type RedistributionInvariantDb,
} from "@/api/lib/observability/data-invariants/case-law-redistribution";
import { productionDataInvariants } from "@/api/lib/observability/data-invariants/catalog";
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
