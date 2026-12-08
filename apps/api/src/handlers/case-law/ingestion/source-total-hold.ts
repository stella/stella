import { asc, isNull, or, sql } from "drizzle-orm";

import { isHeldTooLong } from "@stll/db-load-gate/health";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import { loadGateHealthConfig } from "@/api/env-online-index";

const GATE_HOLD_CAUSE = "admission_held";

/**
 * How far a refresh that ends before its claim moves the source's slot. It
 * lands behind every source already due, so one source that cannot be counted
 * never keeps the others from their turn, and it is asked again within the
 * hour.
 */
export const SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS = 30 * 60_000;

type SourceHoldHeartbeatOptions = {
  heldSince: Date | null;
  now: number;
};

/** Uses the backfill alarm's existing namespace, dimension and yielded gauge. */
export const sourceStoredTotalHoldHeartbeat = ({
  heldSince,
  now,
}: SourceHoldHeartbeatOptions) => ({
  _aws: {
    Timestamp: now,
    CloudWatchMetrics: [
      {
        Namespace: "Stella/Backfill",
        Dimensions: [["Backfill"]],
        Metrics: [{ Name: "BackfillYielded", Unit: "Count" }],
      },
    ],
  },
  Backfill: "caseLaw.sourceStoredTotal",
  BackfillYielded: heldSince === null ? 0 : 1,
  heldSince: heldSince?.getTime() ?? null,
  heldTooLong: isHeldTooLong(
    { heldSince: heldSince?.getTime() ?? null },
    now,
    loadGateHealthConfig(),
  ),
  holdCause: heldSince === null ? "none" : GATE_HOLD_CAUSE,
});

export const emitSourceStoredTotalHoldHeartbeats = async (
  scopedDb: ScopedDb,
) => {
  const row = await scopedDb(async (tx) =>
    (
      await tx
        .select({
          heldSince: caseLawSources.storedTotalHeldSince,
        })
        .from(caseLawSources)
        // A hold counts while its source is due, and while it waits out the
        // backoff a hold moved its slot by.
        .where(
          or(
            isNull(caseLawSources.storedTotalNextRefreshAt),
            sql`${caseLawSources.storedTotalNextRefreshAt} <= clock_timestamp() + ${SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS} * interval '1 millisecond'`,
          ),
        )
        .orderBy(asc(caseLawSources.storedTotalHeldSince))
        .limit(1)
    ).at(0),
  );
  // EMF must be at the log root to be consumed by CloudWatch.
  process.stdout.write(
    `${JSON.stringify(
      sourceStoredTotalHoldHeartbeat({
        heldSince: row?.heldSince ?? null,
        now: Temporal.Now.instant().epochMilliseconds,
      }),
    )}\n`,
  );
};
