import { and, count, eq, isNotNull } from "drizzle-orm";

import { schedulerJobs } from "@/api/db/schema";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantReadDb,
  judgeDataInvariant,
  MAX_LOGGED_FINDINGS,
} from "@/api/lib/observability/data-invariants/invariant";
import type { SchedulerJobParkReason } from "@/api/lib/scheduler/parking-consts";

/** More jobs are parked than one run lists by name. */
type ParkedJobsOverflow = "parked-jobs-overflow";

/**
 * No enabled scheduler job is parked. A parked job's work stops where its
 * last run failed until a release changes it, so each one is a finding for as
 * long as it stays parked, not only when it parks. A disabled job runs on no
 * release, so its park is not a finding until it is enabled again.
 */
export const schedulerParkedJobsInvariant = ({
  db,
}: {
  db: DataInvariantReadDb;
}): DataInvariant<
  SchedulerJobParkReason | ParkedJobsOverflow,
  typeof DATA_INVARIANT_ID.schedulerParkedJobs
> => ({
  id: DATA_INVARIANT_ID.schedulerParkedJobs,
  owner: "scheduler",
  severity: "warning",
  check: async () => {
    const { jobs, parkedCount, parked } = await db(async (tx) => {
      const [counted] = await tx
        .select({ jobs: count(), parked: count(schedulerJobs.parkedReason) })
        .from(schedulerJobs)
        .where(eq(schedulerJobs.enabled, true));
      // A run logs no more findings than this; past it, one finding says so.
      const rows = await readBounded(
        tx
          .select({
            id: schedulerJobs.id,
            reason: schedulerJobs.parkedReason,
            timeouts: schedulerJobs.consecutiveStatementTimeouts,
          })
          .from(schedulerJobs)
          .where(
            and(
              eq(schedulerJobs.enabled, true),
              isNotNull(schedulerJobs.parkedReason),
            ),
          )
          .orderBy(schedulerJobs.id)
          .$dynamic(),
        MAX_LOGGED_FINDINGS,
      );
      return {
        jobs: counted?.jobs ?? 0,
        parkedCount: counted?.parked ?? 0,
        parked: rows,
      };
    });
    if (parked.type === "overflow") {
      return judgeDataInvariant(jobs, [
        {
          target: "scheduler_jobs",
          reason: "parked-jobs-overflow",
          observed: parkedCount,
          expected: `no scheduler job parked; more than ${parked.cap} are`,
        },
      ]);
    }
    return judgeDataInvariant(
      jobs,
      parked.rows.flatMap(({ id, reason, timeouts }) =>
        reason === null
          ? []
          : [
              {
                target: id,
                reason,
                observed: timeouts,
                expected: "no scheduler job parked",
              },
            ],
      ),
    );
  },
});
