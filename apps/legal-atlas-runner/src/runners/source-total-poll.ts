/**
 * The standing sweep over the totals publishers report holding.
 *
 * Held-vs-total coverage needs a denominator, and only some publishers
 * expose a cheap count. Every adapter is asked, and answers with the count,
 * with "my publisher exposes none", or with the probe that failed; where a
 * publisher exposes none, an operator records its own stated figure, with the
 * origin kept alongside so a reader can tell a measured number from a
 * transcribed one.
 *
 * What decides a sweep is when each source was last recorded or asked, not
 * an interval this process has been awake for. The wake is frequent and
 * cheap; that gate is what makes the cadence weekly, and it is the reason a
 * deployment neither loses a cycle nor re-asks every publisher on boot.
 *
 * A probe that yields no usable number leaves the stored total as it is:
 * the total is the last figure a publisher actually stated, and a failed
 * probe is not evidence that it changed. The failure itself is recorded
 * beside it, so a total that can no longer be read says since when.
 *
 * Kept free of the runner's DB, env and process imports so the gate and the
 * pacing can be exercised on their own.
 */

import { panic } from "better-result";

import { ingestionStopKindOf } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { readingOfSourceTotal } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  type SourceAdapter,
  type SourceTotalBasis,
  type SourceTotalCount,
  sourceTotalProbeFailed,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import type {
  SourceReportedTotal,
  SourceTotalProbeLease,
} from "@/api/handlers/case-law/ingestion/source-totals";
import { errorTag } from "@/api/lib/errors/error-tag";

import { DRAIN_CHECK_SLICE_MS } from "./sk-document-drain";
import {
  selectDueCountingAdapters,
  SOURCE_TOTAL_POLL_OUTCOME,
  SOURCE_TOTAL_STALE_AFTER_MS,
  type SourceTotalPollOutcome,
  type SourceTotalPollTally,
  tallySourceTotalPollOutcomes,
} from "./source-total-outcomes";

export type SourceTotalPollSummary = SourceTotalPollTally & {
  /**
   * The most recent failure's structural tag, so an error rate has a cause
   * beside it. A tag rather than the error, reduced here rather than at the
   * sink: a message can carry more than an operator asked to see, and a
   * summary that never holds one cannot leak one.
   */
  lastErrorTag: string | undefined;
};

export type SourceTotalPollTiming = {
  /** Gap between two staleness checks. Most of them ask nobody anything. */
  wakeIntervalMs: number;
  /** Age at which a recorded total is asked for again. */
  staleAfterMs: number;
  /** Per-probe budget. Publishers compute a full-range count slowly. */
  probeTimeoutMs: number;
};

export const SOURCE_TOTAL_POLL_TIMING = {
  // Well under the staleness window, so the effective cadence is the window
  // rather than the wake: a total that falls due is refreshed within hours,
  // and the checks in between cost one bounded read.
  wakeIntervalMs: 6 * 60 * 60 * 1000,
  staleAfterMs: SOURCE_TOTAL_STALE_AFTER_MS,
  probeTimeoutMs: 120_000,
} as const satisfies SourceTotalPollTiming;

export type RecordSourceTotalOptions = {
  adapterKey: string;
  asOf: Date;
  total: number;
  /** What the count measures; the writer labels it from this alone. */
  basis: SourceTotalBasis;
};

export type RecordUnreadableTotalOptions = {
  adapterKey: string;
  at: Date;
  errorTag: string;
};

type Probe = () => Promise<SourceTotalCount>;

type HeldProbeOptions = {
  probe: Probe;
  withLease: (
    work: (lease: SourceTotalProbeLease) => Promise<SourceTotalCount | null>,
  ) => Promise<SourceTotalCount | null>;
};

export const probeSourceTotalUnderPublisherHold = async ({
  probe,
  withLease,
}: HeldProbeOptions): Promise<SourceTotalCount | null> =>
  await withLease(async (lease) => {
    const { beforeRemoteEffect, extendHold, publisherHeldUntilMs } = lease;
    if (publisherHeldUntilMs !== undefined) {
      return null;
    }
    return await beforeRemoteEffect(async () => {
      try {
        const count = await probe();
        // A refusal the adapter returned holds the source as a thrown one does.
        if (count.type === "probe-failed" && count.refusal !== undefined) {
          await extendHold(count.refusal);
        }
        return count;
      } catch (error) {
        if (
          ingestionStopKindOf(error) === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
        ) {
          await extendHold(error);
        }
        throw error;
      }
    });
  });

export type SourceTotalPollOptions = {
  adapters: readonly SourceAdapter[];
  /** Stops the sweep without abandoning the probe already in flight. */
  /** Starts the stored hold of a source that refused its count. */
  holdRefusedSource: (options: {
    adapterKey: SourceAdapter["key"];
    error: Error;
  }) => Promise<void>;
  isDraining: () => boolean;
  now: () => number;
  /** Null defers the probe without recording an ask. */
  probeHeldTotal: (
    adapterKey: SourceAdapter["key"],
    minimumHoldMs: number,
    probe: Probe,
  ) => Promise<SourceTotalCount | null>;
  readTotals: () => Promise<readonly SourceReportedTotal[]>;
  /** Records one total; false when no source carries the adapter key. */
  recordTotal: (options: RecordSourceTotalOptions) => Promise<boolean>;
  /** Records that the publisher's total could not be read. */
  recordUnreadable: (options: RecordUnreadableTotalOptions) => Promise<void>;
  /** Receives the tallies of a sweep that asked somebody. */
  report: (summary: SourceTotalPollSummary) => void;
  sleep: (ms: number) => Promise<void>;
  timing: SourceTotalPollTiming;
};

type ProbedSourceTotal = {
  type: "probed";
  adapter: SourceAdapter;
  count: SourceTotalCount;
  /**
   * When this publisher answered: it dates the figure and orders the read
   * against others, so a fast answer is not dated by the slowest probe.
   */
  answeredAt: Date;
};

type SettledSourceTotal = {
  outcome: SourceTotalPollOutcome | null;
  errorTag: string | undefined;
};

type ProbeSourceTotalOptions = {
  adapter: SourceAdapter;
  holdRefusedSource: SourceTotalPollOptions["holdRefusedSource"];
  probeHeldTotal: SourceTotalPollOptions["probeHeldTotal"];
  markAsked: () => void;
  timeoutMs: number;
  now: () => number;
};

type SourceTotalProbeResult =
  ProbedSourceTotal | { type: "admission-failed"; errorTag: string } | null;

/**
 * One probe against one publisher.
 *
 * The adapter classifies its own answer, so a publisher that states no total
 * and a request that broke arrive here already apart. Admission can fail
 * before the publisher is asked, and leaves its probe due.
 */
const probeSourceTotal = async ({
  adapter,
  holdRefusedSource,
  markAsked,
  probeHeldTotal,
  timeoutMs,
  now,
}: ProbeSourceTotalOptions): Promise<SourceTotalProbeResult> => {
  const probeState: { answeredAt?: Date } = {};
  const ask = async () => {
    markAsked();
    try {
      return await adapter.getTotalCount(AbortSignal.timeout(timeoutMs));
    } finally {
      probeState.answeredAt = new Date(now());
    }
  };
  const minimumHoldMs = adapter.reconciliation.publisherRefusalHoldMs;
  let count: SourceTotalCount | null;
  try {
    count =
      minimumHoldMs === undefined
        ? await ask()
        : await probeHeldTotal(adapter.key, minimumHoldMs, ask);
  } catch (error) {
    const tag = errorTag(error);
    if (probeState.answeredAt === undefined) {
      return { type: "admission-failed", errorTag: tag };
    }
    count = sourceTotalProbeFailed(tag, error);
  }
  // A leased probe has stored its own hold already.
  if (
    minimumHoldMs === undefined &&
    count?.type === "probe-failed" &&
    count.refusal !== undefined
  ) {
    const error = count.refusal;
    try {
      await holdRefusedSource({ adapterKey: adapter.key, error });
    } catch (holdError) {
      count = sourceTotalProbeFailed(errorTag(holdError), holdError);
    }
  }
  return count === null
    ? null
    : {
        type: "probed",
        adapter,
        count,
        answeredAt:
          probeState.answeredAt ?? panic("Source total probe did not ask"),
      };
};

type RecordProbedTotalOptions = {
  probed: ProbedSourceTotal;
  recordTotal: (options: RecordSourceTotalOptions) => Promise<boolean>;
  recordUnreadable: (options: RecordUnreadableTotalOptions) => Promise<void>;
};

/**
 * Record a read that yielded no usable number. Its own failure is the
 * probe's outcome too, and must not escape for the same reason the total's
 * may not.
 */
const recordUnreadableTotal = async ({
  adapterKey,
  at,
  errorTag: tag,
  recordUnreadable,
}: RecordUnreadableTotalOptions &
  Pick<
    RecordProbedTotalOptions,
    "recordUnreadable"
  >): Promise<SettledSourceTotal> => {
  try {
    await recordUnreadable({ adapterKey, at, errorTag: tag });
    return { outcome: SOURCE_TOTAL_POLL_OUTCOME.FAILED, errorTag: tag };
  } catch (error) {
    return {
      outcome: SOURCE_TOTAL_POLL_OUTCOME.FAILED,
      errorTag: errorTag(error),
    };
  }
};

/**
 * Persist one probed count, or account for why none was persisted. The
 * writer owns what counts as a usable number, so its rules are not restated
 * here — but its rejection must not escape: the probes settle together, and
 * a throw would lose the result of every other source in the sweep.
 */
const recordProbedTotal = async ({
  probed: { adapter, count, answeredAt: asOf },
  recordTotal,
  recordUnreadable,
}: RecordProbedTotalOptions): Promise<SettledSourceTotal> => {
  const reading = readingOfSourceTotal({ adapterKey: adapter.key, count });
  switch (reading.type) {
    case "no-count": {
      return {
        outcome: SOURCE_TOTAL_POLL_OUTCOME.NO_COUNT,
        errorTag: undefined,
      };
    }
    case "unreadable": {
      return await recordUnreadableTotal({
        adapterKey: adapter.key,
        at: asOf,
        errorTag: reading.errorTag,
        recordUnreadable,
      });
    }
    case "total": {
      try {
        const applied = await recordTotal({
          adapterKey: adapter.key,
          asOf,
          total: reading.total,
          basis: reading.basis,
        });
        // An adapter the sources table does not carry is registry drift: the
        // number is unattributable, so it is counted and reported rather
        // than dropped.
        return {
          outcome: applied
            ? SOURCE_TOTAL_POLL_OUTCOME.RECORDED
            : SOURCE_TOTAL_POLL_OUTCOME.UNKNOWN_SOURCE,
          errorTag: undefined,
        };
      } catch (error) {
        return {
          outcome: SOURCE_TOTAL_POLL_OUTCOME.FAILED,
          errorTag: errorTag(error),
        };
      }
    }
    default: {
      reading satisfies never;
      return panic(
        `unhandled source-total reading: ${JSON.stringify(reading)}`,
      );
    }
  }
};

type SweepOptions = Omit<SourceTotalPollOptions, "report" | "sleep"> & {
  /** Written as each source is asked, so the gate can run off the ask. */
  askedAt: Map<string, number>;
};

/**
 * One wake. Returns null when there was nothing to say: every total fresh,
 * or a drain that arrived before anything was written.
 */
const sweepSourceTotals = async ({
  adapters,
  askedAt,
  holdRefusedSource,
  isDraining,
  now,
  probeHeldTotal,
  readTotals,
  recordTotal,
  recordUnreadable,
  timing,
}: SweepOptions): Promise<SourceTotalPollSummary | null> => {
  let totals: readonly SourceReportedTotal[];
  try {
    totals = await readTotals();
  } catch (error) {
    // A read that failed is not "everything is fresh", so it is reported
    // rather than passed over in silence.
    return {
      ...tallySourceTotalPollOutcomes([]),
      lastErrorTag: errorTag(error),
    };
  }

  const askedAtSweepStart = now();
  const due = selectDueCountingAdapters({
    adapters,
    askedAt,
    now: askedAtSweepStart,
    staleAfterMs: timing.staleAfterMs,
    totals,
  });
  if (due.length === 0) {
    return null;
  }

  // One request per publisher, each a different host, so the sweep runs them
  // together rather than serializing behind the slowest count.
  const probed = (
    await Promise.all(
      due.map(
        async (adapter) =>
          await probeSourceTotal({
            adapter,
            holdRefusedSource,
            markAsked: () => {
              askedAt.set(adapter.key, askedAtSweepStart);
            },
            probeHeldTotal,
            timeoutMs: timing.probeTimeoutMs,
            now,
          }),
      ),
    )
  ).filter((probe) => probe !== null);

  // A drain stops the sweep before it writes rather than part-way through
  // it: a run that was cut short states nothing about the totals it read.
  if (probed.length === 0 || isDraining()) {
    return null;
  }

  const settled = await Promise.all(
    probed.map(async (probe) =>
      probe.type === "admission-failed"
        ? { outcome: null, errorTag: probe.errorTag }
        : await recordProbedTotal({
            probed: probe,
            recordTotal,
            recordUnreadable,
          }),
    ),
  );

  let lastErrorTag: string | undefined;
  const outcomes: SourceTotalPollOutcome[] = [];
  for (const { outcome, errorTag: tag } of settled) {
    if (outcome !== null) {
      outcomes.push(outcome);
    }
    if (tag !== undefined) {
      lastErrorTag = tag;
    }
  }

  return {
    ...tallySourceTotalPollOutcomes(outcomes),
    lastErrorTag,
  };
};

/**
 * Sweep until the process drains.
 *
 * The first sweep runs before the first sleep, which is what lets a source
 * that has never been measured be filled on the next deployment instead of
 * a wake later. The recorded date is what keeps that from re-asking every
 * publisher each time the daemon restarts.
 */
export const runSourceTotalPoll = async ({
  adapters,
  holdRefusedSource,
  isDraining,
  now,
  probeHeldTotal,
  readTotals,
  recordTotal,
  recordUnreadable,
  report,
  sleep,
  timing,
}: SourceTotalPollOptions): Promise<void> => {
  // Per process: the persisted date is what survives a restart, this only
  // keeps a source that persists nothing from being asked every wake.
  const askedAt = new Map<string, number>();

  while (!isDraining()) {
    const summary = await sweepSourceTotals({
      adapters,
      askedAt,
      holdRefusedSource,
      isDraining,
      now,
      probeHeldTotal,
      readTotals,
      recordTotal,
      recordUnreadable,
      timing,
    });
    if (summary !== null) {
      report(summary);
    }

    // Sliced so a drain request interrupts an interval of hours within a
    // second.
    let remainingMs = timing.wakeIntervalMs;
    while (remainingMs > 0 && !isDraining()) {
      const sliceMs = Math.min(remainingMs, DRAIN_CHECK_SLICE_MS);
      await sleep(sliceMs);
      remainingMs -= sliceMs;
    }
  }
};
