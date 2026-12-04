/**
 * When a case-law source stops asking its publisher: the park.
 *
 * The cycle backoff tops out at a minute and lives in the runner's loop, so a
 * restarted worker starts it again: an adapter whose parser rejects a
 * publisher's answer would refetch that answer all day. A failure that
 * outlasts any retry is read from the stored cycle events, which survive a
 * restart, and the adapter then asks once a day. That daily attempt is also
 * how it recovers: a deployed fix, or a publisher back from a long outage,
 * ends the run on the next attempt.
 *
 * Nothing here decides why a cycle failed. The same error, with no page
 * stored, over many cycles and many hours is the whole evidence, so a short
 * outage never parks a source and an error whose text varies never does
 * either.
 *
 * One definition serves the runner, which acts on a park, and the ingestion
 * report, which states it: a parked source ingests nothing for a day at a
 * time, and the operator reading the report must see that rather than infer
 * it from a failed last event.
 */
import { sql } from "drizzle-orm";

import { DAY_IN_MS } from "@stll/time";

import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { typedPgArray } from "@/api/lib/search/sql";

const HOUR_IN_MS = 60 * 60 * 1000;

/** Fewer identical failures than this can still be bad luck. */
export const ADAPTER_PARK_MIN_CYCLES = 5;
/** Longer than an ordinary publisher outage or maintenance window. */
export const ADAPTER_PARK_MIN_DURATION_MS = 6 * HOUR_IN_MS;
/** How often a parked adapter asks the publisher again. */
export const ADAPTER_PARK_ATTEMPT_INTERVAL_MS = DAY_IN_MS;

export type AdapterFailureRun = {
  cycles: number;
  startedAtMs: number;
  lastAtMs: number;
};

export type AdapterPark = {
  cycles: number;
  /** When the run of identical failures that parked the source began. */
  failingSinceMs: number;
  untilMs: number;
};

/** Null when the adapter may run a cycle now. */
export const adapterParkOf = (
  run: AdapterFailureRun | null,
  nowMs: number,
): AdapterPark | null => {
  if (
    run === null ||
    run.cycles < ADAPTER_PARK_MIN_CYCLES ||
    run.lastAtMs - run.startedAtMs < ADAPTER_PARK_MIN_DURATION_MS
  ) {
    return null;
  }
  const untilMs = run.lastAtMs + ADAPTER_PARK_ATTEMPT_INTERVAL_MS;
  return untilMs > nowMs
    ? {
        cycles: run.cycles,
        failingSinceMs: run.startedAtMs,
        untilMs,
      }
    : null;
};

/**
 * The unbroken run of identical failed cycles each source's latest event
 * ends, for every source whose latest event failed, stored no page and
 * carries a message; any other source is absent from the map. The run is
 * defined once, in `case_law_source_failure_runs`, which the public coverage
 * read shares; the boundary is compared there, at the column's microsecond
 * precision, never as a millisecond JS Date.
 */
export const readAdapterFailureRunsIn = async (
  tx: Transaction,
  sourceIds: readonly SafeId<"caseLawSource">[],
): Promise<Map<SafeId<"caseLawSource">, AdapterFailureRun>> => {
  if (sourceIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      sourceId: sql<SafeId<"caseLawSource">>`run.source_id`,
      cycles: sql<number>`run.cycles`,
      startedAt: sql<string>`run.started_at`,
      lastAt: sql<string>`run.last_at`,
    })
    .from(
      sql`public.case_law_source_failure_runs(${typedPgArray(sourceIds, "uuid")}) AS run`,
    );
  return new Map(
    rows.map((row) => [
      row.sourceId,
      {
        cycles: row.cycles,
        startedAtMs: new Date(row.startedAt).getTime(),
        lastAtMs: new Date(row.lastAt).getTime(),
      },
    ]),
  );
};
