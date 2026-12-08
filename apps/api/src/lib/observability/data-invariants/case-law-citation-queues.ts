import { count, min } from "drizzle-orm";

import {
  caseLawCitationArrivals,
  caseLawCitationHostReopens,
} from "@/api/db/schema";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantFinding,
  type DataInvariantReadDb,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";

type CitationQueueReason = "queue-stalled" | "host-failing";

/** Past this, an entry is no longer waiting on its next drain turn. */
const QUEUE_STALL_MINUTES = 60;
const MINUTE_IN_MS = 60_000;

type CitationQueueReading = {
  queue: "arrivals" | "host-reopens";
  depth: number;
  /** When the oldest entry was queued; null when the queue is empty. */
  oldestAt: Date | null;
  /** Queued hosts whose last drain step failed; arrivals record none. */
  failing: number;
};

/** Both queues are short-lived; a full aggregate over each is the probe. */
const readCitationQueues = async (
  db: DataInvariantReadDb,
): Promise<readonly CitationQueueReading[]> =>
  await db(async (tx) => {
    const [arrivals] = await tx
      .select({
        depth: count(),
        oldestAt: min(caseLawCitationArrivals.createdAt),
      })
      .from(caseLawCitationArrivals);
    const [hosts] = await tx
      .select({
        depth: count(),
        oldestAt: min(caseLawCitationHostReopens.createdAt),
        failing: count(caseLawCitationHostReopens.lastFailure),
      })
      .from(caseLawCitationHostReopens);
    return [
      {
        queue: "arrivals",
        depth: arrivals?.depth ?? 0,
        oldestAt: arrivals?.oldestAt ?? null,
        failing: 0,
      },
      {
        queue: "host-reopens",
        depth: hosts?.depth ?? 0,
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
            reason: "host-failing" as const,
            observed: failing,
            expected: "no queued host whose last drain step failed",
          },
        ]
      : []),
  ];
};

/**
 * The citation graph's two queues drain: an arrival or a queued host waits at
 * most an hour, and no queued host is failing. A queued host's citations are
 * hidden from readers until it drains, so a stalled queue is missing links.
 */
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
      readings.reduce((sum, { depth }) => sum + depth, 0),
      readings.flatMap((reading) => queueFindings(reading, now)),
    );
  },
});
