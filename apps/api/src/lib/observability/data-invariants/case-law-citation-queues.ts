import { count, isNotNull, min } from "drizzle-orm";

import {
  caseLawCitationArrivals,
  caseLawCitationHostReopens,
  caseLawCitationKeyReopens,
} from "@/api/db/schema";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantFinding,
  type DataInvariantReadDb,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";

type CitationQueueReason = "queue-stalled" | "host-failing" | "key-failing";

/** Past this, an entry is no longer waiting on its next drain turn. */
const QUEUE_STALL_MINUTES = 60;
const MINUTE_IN_MS = 60_000;

type CitationQueueReading = {
  queue: "arrivals" | "host-reopens" | "key-reopens";
  checked: number;
  /** When the oldest entry was queued; null when the queue is empty. */
  oldestAt: Date | null;
  /** For keys this is a presence probe, not a census. */
  failing: number;
};

/** An online index build can hold back key scans. Probe the age and failure
 * indexes independently so the check stays bounded during a backlog. */
const readCitationQueues = async (
  db: DataInvariantReadDb,
): Promise<readonly CitationQueueReading[]> =>
  await db(async (tx) => {
    const [arrivals] = await tx
      .select({
        checked: count(),
        oldestAt: min(caseLawCitationArrivals.createdAt),
      })
      .from(caseLawCitationArrivals);
    const [hosts] = await tx
      .select({
        checked: count(),
        oldestAt: min(caseLawCitationHostReopens.createdAt),
        failing: count(caseLawCitationHostReopens.lastFailure),
      })
      .from(caseLawCitationHostReopens);
    const [oldestKey] = await tx
      .select({ createdAt: caseLawCitationKeyReopens.createdAt })
      .from(caseLawCitationKeyReopens)
      .orderBy(caseLawCitationKeyReopens.createdAt)
      .limit(1);
    const failedKeys = await tx
      .select({ id: caseLawCitationKeyReopens.id })
      .from(caseLawCitationKeyReopens)
      .where(isNotNull(caseLawCitationKeyReopens.lastFailure))
      .limit(1);
    return [
      {
        queue: "key-reopens",
        checked: oldestKey === undefined ? 0 : 1,
        oldestAt: oldestKey?.createdAt ?? null,
        failing: failedKeys.length,
      },
      {
        queue: "arrivals",
        checked: arrivals?.checked ?? 0,
        oldestAt: arrivals?.oldestAt ?? null,
        failing: 0,
      },
      {
        queue: "host-reopens",
        checked: hosts?.checked ?? 0,
        oldestAt: hosts?.oldestAt ?? null,
        failing: hosts?.failing ?? 0,
      },
    ];
  });

const queueFindings = (
  { queue, oldestAt, failing }: CitationQueueReading,
  now: Date,
): DataInvariantFinding<CitationQueueReason>[] => {
  const ageMinutes =
    oldestAt === null
      ? null
      : Math.floor((now.getTime() - oldestAt.getTime()) / MINUTE_IN_MS);
  return [
    ...(ageMinutes !== null && ageMinutes > QUEUE_STALL_MINUTES
      ? [
          {
            target: queue,
            reason: "queue-stalled" as const,
            observed: ageMinutes,
            expected: `oldest entry at most ${QUEUE_STALL_MINUTES} minutes old`,
          },
        ]
      : []),
    ...(failing > 0
      ? [
          {
            target: queue,
            reason:
              queue === "key-reopens"
                ? ("key-failing" as const)
                : ("host-failing" as const),
            observed: failing,
            expected: "no queued reopen whose last drain step failed",
          },
        ]
      : []),
  ];
};

/** Age runs from enqueue, so retries and partial progress cannot hide a backlog. */
export const caseLawCitationQueuesInvariant = ({
  db,
}: {
  db: DataInvariantReadDb;
}): DataInvariant<
  CitationQueueReason,
  typeof DATA_INVARIANT_ID.caseLawCitationQueues
> => ({
  id: DATA_INVARIANT_ID.caseLawCitationQueues,
  owner: "case-law-ingestion",
  severity: "warning",
  check: async ({ now }) => {
    const readings = await readCitationQueues(db);
    return judgeDataInvariant(
      readings.reduce((sum, { checked }) => sum + checked, 0),
      readings.flatMap((reading) => queueFindings(reading, now)),
    );
  },
});
