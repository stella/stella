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
 * outage never parks a source. Whether a source is failing at all is read
 * apart, by status alone ({@link SourceFailureRuns}).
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
 * The attempts that did not complete which a source's latest attempt ends,
 * as two runs: every one since its latest completed attempt, failed or timed
 * out alike, counted by status alone (whether the source is failing), and the
 * identical failures with no page stored at its end (whether it is parked).
 * Only a completed attempt ends a run. A paused attempt (our own brake or
 * lease, not the publisher) is no attempt here: it neither extends nor ends
 * a run.
 */
export type SourceFailureRuns = {
  /** Failed or timed-out attempts in a row, counted up to 1000. */
  failedCycles: number;
  /** The first failed attempt of the run. */
  failingSinceMs: number;
  /** The latest attempt. */
  lastAtMs: number;
  /**
   * Null when the latest attempt timed out, stored a page or carries no
   * message.
   */
  park: AdapterFailureRun | null;
};

/**
 * The failure runs of every source whose latest attempt failed or timed out;
 * any other source is absent from the map. Defined once, in
 * `case_law_source_failure_runs`, which the public coverage read shares;
 * the boundaries are compared there, at the column's microsecond precision,
 * never as a millisecond JS Date.
 */
export const readAdapterFailureRunsIn = async (
  tx: Transaction,
  sourceIds: readonly SafeId<"caseLawSource">[],
): Promise<Map<SafeId<"caseLawSource">, SourceFailureRuns>> => {
  if (sourceIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      sourceId: sql<SafeId<"caseLawSource">>`run.source_id`,
      failedCycles: sql<number>`run.failed_cycles`,
      failingSince: sql<string>`run.failing_since`,
      parkCycles: sql<number>`run.park_cycles`,
      parkStartedAt: sql<string | null>`run.park_started_at`,
      lastAt: sql<string>`run.last_at`,
    })
    .from(
      sql`public.case_law_source_failure_runs(${typedPgArray(sourceIds, "uuid")}) AS run`,
    );
  return new Map(
    rows.map((row) => [
      row.sourceId,
      sourceFailureRunsOf({
        failedCycles: row.failedCycles,
        failingSince: row.failingSince,
        parkCycles: row.parkCycles,
        parkStartedAt: row.parkStartedAt,
        lastAt: row.lastAt,
      }),
    ]),
  );
};

/** One function row, as the readers of either shape receive it. */
export const sourceFailureRunsOf = (row: {
  failedCycles: number;
  failingSince: string;
  parkCycles: number;
  parkStartedAt: string | null;
  lastAt: string;
}): SourceFailureRuns => {
  const lastAtMs = new Date(row.lastAt).getTime();
  return {
    failedCycles: row.failedCycles,
    failingSinceMs: new Date(row.failingSince).getTime(),
    lastAtMs,
    park:
      row.parkCycles > 0 && row.parkStartedAt !== null
        ? {
            cycles: row.parkCycles,
            startedAtMs: new Date(row.parkStartedAt).getTime(),
            lastAtMs,
          }
        : null,
  };
};
