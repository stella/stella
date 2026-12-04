import { describe, expect, test } from "bun:test";

import {
  CYCLE_OUTCOME,
  INGESTION_PAUSE_REASON,
  INGESTION_STOP_KIND,
  type IngestionStopKind,
} from "@stll/legal-atlas/ingestion-cycle";

import {
  type CadenceStep,
  type CadenceStreaks,
  classifyCycleProductivity,
  CYCLE_CADENCE,
  CYCLE_PRODUCTIVITY,
  cycleMadeProgress,
  type CycleResult,
  cycleStopKind,
  failureBackoffMs,
  INITIAL_CADENCE_STREAKS,
  INITIAL_STALL_ALERT,
  QUIET_THRESHOLD,
  type StallAlertState,
  type StallAlertStep,
  stepAdapterCycleHealth,
  stepCadence,
  stepStallAlert,
  UNPRODUCTIVE_THRESHOLD,
} from "./cycle-progress";
import { ingestionHealthRecord } from "./ingestion-health";

const OUTCOMES = Object.values(CYCLE_OUTCOME);

/** Rows written in a cycle, spanning none through many. */
const INSERTED = [0, 1, 250] as const;
/** Decisions the dedup short-circuit dropped; 550 is a whole stored corpus. */
const SKIPPED = [0, 1, 550] as const;
const PAGES = [0, 1] as const;
const CURSOR_ADVANCED = [false, true] as const;

/** Every shape a returned cycle can take. */
const CYCLES = OUTCOMES.flatMap((outcome) =>
  INSERTED.flatMap((inserted) =>
    SKIPPED.flatMap((skipped) =>
      PAGES.flatMap((pagesProcessed) =>
        CURSOR_ADVANCED.map((cursorAdvanced): CycleResult => {
          switch (outcome) {
            case CYCLE_OUTCOME.COMPLETED:
              return {
                inserted,
                skipped,
                pagesProcessed,
                cursorAdvanced,
                outcome,
              };
            case CYCLE_OUTCOME.PAUSED:
              return {
                inserted,
                skipped,
                pagesProcessed,
                cursorAdvanced,
                outcome,
                pauseReason:
                  INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
              };
            case CYCLE_OUTCOME.FAILED:
              return {
                inserted,
                skipped,
                pagesProcessed,
                cursorAdvanced,
                outcome,
                stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
              };
            case CYCLE_OUTCOME.TIMEOUT:
              return {
                inserted,
                skipped,
                pagesProcessed,
                cursorAdvanced,
                outcome,
                stopKind: INGESTION_STOP_KIND.DEADLINE,
              };
            default:
              outcome satisfies never;
              throw new Error(`Unhandled cycle outcome: ${String(outcome)}`);
          }
        }),
      ),
    ),
  ),
) satisfies readonly CycleResult[];

/**
 * The cycle that escaped detection in production: the page budget could not
 * fit the cycle deadline, so every cycle timed out after re-fetching the whole
 * stored corpus and writing nothing.
 */
const RESCAN_CYCLE = {
  outcome: CYCLE_OUTCOME.TIMEOUT,
  stopKind: INGESTION_STOP_KIND.DEADLINE,
  inserted: 0,
  skipped: 550,
  pagesProcessed: 12,
  // A re-scan walks forward through stored ground, so it moves the cursor too.
  // The backoff must still hold: this is the case the hourly cadence is priced
  // for, not one the cursor can talk its way out of.
  cursorAdvanced: true,
} satisfies CycleResult;

/** The same adapter while it is genuinely writing rows, still too slow to finish. */
const SLOW_PRODUCTIVE_CYCLE = {
  outcome: CYCLE_OUTCOME.TIMEOUT,
  stopKind: INGESTION_STOP_KIND.DEADLINE,
  inserted: 40,
  skipped: 510,
  pagesProcessed: 12,
  cursorAdvanced: true,
} satisfies CycleResult;

/** A caught-up adapter re-returning its own cursor: a page walked, nowhere new. */
const QUIET_CYCLE = {
  outcome: CYCLE_OUTCOME.COMPLETED,
  inserted: 0,
  skipped: 0,
  pagesProcessed: 1,
  cursorAdvanced: false,
} satisfies CycleResult;

/**
 * An enumeration crossing listing pages that hold no decisions for it.
 *
 * The shape a search-based historical walk takes while it re-lists a year to
 * check the identities it collected: pages fetched, nothing to write, and a
 * cursor that keeps moving because there is more of the source to cover.
 */
const ENUMERATION_CYCLE = {
  outcome: CYCLE_OUTCOME.COMPLETED,
  inserted: 0,
  skipped: 0,
  pagesProcessed: 10,
  cursorAdvanced: true,
} satisfies CycleResult;

const INCONCLUSIVE_CYCLE = {
  outcome: CYCLE_OUTCOME.TIMEOUT,
  stopKind: INGESTION_STOP_KIND.DEADLINE,
  inserted: 0,
  skipped: 0,
  pagesProcessed: 0,
  cursorAdvanced: false,
} satisfies CycleResult;

const repeat = (cycle: CycleResult, times: number): CycleResult[] =>
  Array.from({ length: times }, () => cycle);

/** Fold a run of cycles the way the adapter loop does, keeping every step. */
const runCycles = (cycles: readonly CycleResult[]): CadenceStep[] => {
  let streaks: CadenceStreaks = INITIAL_CADENCE_STREAKS;
  const steps: CadenceStep[] = [];
  for (const cycle of cycles) {
    const step = stepCadence(streaks, cycle);
    streaks = step.streaks;
    steps.push(step);
  }
  return steps;
};

const lastStep = (cycles: readonly CycleResult[]): CadenceStep => {
  const steps = runCycles(cycles);
  const last = steps.at(-1);
  if (!last) {
    throw new Error("runCycles needs at least one cycle");
  }
  return last;
};

describe("cycleMadeProgress", () => {
  test("a cycle that advanced a page is progress, however it ended", () => {
    const stalls = CYCLES.filter(
      (cycle) => cycle.pagesProcessed > 0 && !cycleMadeProgress(cycle),
    );

    expect(stalls).toEqual([]);
  });

  test("rows written without advancing a page are not progress", () => {
    // A corpus-write failure parks the page and preserves the row's previous
    // source hash, so the same decisions are rewritten on every retry. Counting
    // that as progress would reset the streak and backoff forever.
    const progressed = CYCLES.filter(
      (cycle) =>
        cycle.outcome !== CYCLE_OUTCOME.COMPLETED &&
        cycle.inserted > 0 &&
        cycle.pagesProcessed === 0,
    ).filter(cycleMadeProgress);

    expect(progressed).toEqual([]);
  });

  test("a cycle that moved nothing and did not complete is a stall", () => {
    expect(
      cycleMadeProgress({
        outcome: CYCLE_OUTCOME.FAILED,
        stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
        inserted: 0,
        skipped: 0,
        pagesProcessed: 0,
        cursorAdvanced: false,
      }),
    ).toBe(false);
    expect(cycleMadeProgress(INCONCLUSIVE_CYCLE)).toBe(false);
  });

  test("a completed cycle with nothing to do is not a stall", () => {
    expect(
      cycleMadeProgress({
        outcome: CYCLE_OUTCOME.COMPLETED,
        inserted: 0,
        skipped: 0,
        pagesProcessed: 0,
        cursorAdvanced: false,
      }),
    ).toBe(true);
  });
});

describe("classifyCycleProductivity", () => {
  test("the declared states are exactly the reachable ones", () => {
    const produced = new Set(CYCLES.map(classifyCycleProductivity));

    expect([...produced].toSorted()).toEqual(
      Object.values(CYCLE_PRODUCTIVITY).toSorted(),
    );
  });

  test("re-fetching stored decisions and writing none is an unproductive re-scan", () => {
    // The production case: every cycle ended on a timeout, so any check keyed
    // on CYCLE_OUTCOME.COMPLETED read this as a source that was keeping up.
    expect(classifyCycleProductivity(RESCAN_CYCLE)).toBe(
      CYCLE_PRODUCTIVITY.UNPRODUCTIVE_RESCAN,
    );

    const misread = CYCLES.filter(
      (cycle) => cycle.inserted === 0 && cycle.skipped > 0,
    ).filter(
      (cycle) =>
        classifyCycleProductivity(cycle) !==
        CYCLE_PRODUCTIVITY.UNPRODUCTIVE_RESCAN,
    );

    expect(misread).toEqual([]);
  });

  test("a cycle that wrote rows is productive whatever it skipped or how it ended", () => {
    const misread = CYCLES.filter((cycle) => cycle.inserted > 0).filter(
      (cycle) =>
        classifyCycleProductivity(cycle) !== CYCLE_PRODUCTIVITY.PRODUCTIVE,
    );

    expect(misread).toEqual([]);
  });

  test("only a clean cycle that fetched nothing is quiet", () => {
    expect(classifyCycleProductivity(QUIET_CYCLE)).toBe(
      CYCLE_PRODUCTIVITY.QUIET,
    );
    // The same counts on a cycle that ended early say nothing: the source may
    // still have work, so it must not read as caught up.
    expect(classifyCycleProductivity(INCONCLUSIVE_CYCLE)).toBe(
      CYCLE_PRODUCTIVITY.INCONCLUSIVE,
    );

    const quiet = CYCLES.filter(
      (cycle) => classifyCycleProductivity(cycle) === CYCLE_PRODUCTIVITY.QUIET,
    );

    expect(
      quiet.every(
        (cycle) =>
          cycle.outcome === CYCLE_OUTCOME.COMPLETED &&
          cycle.inserted === 0 &&
          cycle.skipped === 0 &&
          !cycle.cursorAdvanced,
      ),
    ).toBe(true);
  });

  test("crossing empty listings is progress, not quiet", () => {
    // Nothing to write does not mean nothing to do: the cursor moved, so the
    // walk covered source it does not hold and has more ahead of it.
    expect(classifyCycleProductivity(ENUMERATION_CYCLE)).toBe(
      CYCLE_PRODUCTIVITY.PRODUCTIVE,
    );

    const misread = CYCLES.filter(
      (cycle) =>
        cycle.inserted === 0 && cycle.skipped === 0 && cycle.cursorAdvanced,
    ).filter(
      (cycle) =>
        classifyCycleProductivity(cycle) !== CYCLE_PRODUCTIVITY.PRODUCTIVE,
    );

    expect(misread).toEqual([]);
  });
});

describe("stepCadence", () => {
  test("a sustained re-scan backs off and raises the signal", () => {
    const steps = runCycles(repeat(RESCAN_CYCLE, UNPRODUCTIVE_THRESHOLD));
    const tripped = steps.at(-1);

    expect(steps.slice(0, -1).map((step) => step.cadence)).toEqual(
      Array.from(
        { length: UNPRODUCTIVE_THRESHOLD - 1 },
        () => CYCLE_CADENCE.FAST,
      ),
    );
    expect(steps.slice(0, -1).map((step) => step.unproductiveRescan)).toEqual(
      Array.from({ length: UNPRODUCTIVE_THRESHOLD - 1 }, () => null),
    );
    expect(tripped?.cadence).toBe(CYCLE_CADENCE.UNPRODUCTIVE_BACKOFF);
    expect(tripped?.unproductiveRescan).toEqual({
      unproductiveCycles: UNPRODUCTIVE_THRESHOLD,
      decisionsProcessed: RESCAN_CYCLE.skipped,
      decisionsWritten: 0,
    });
  });

  test("the signal keeps firing while the condition holds", () => {
    // Once backed off the adapter cycles about once an hour, so re-reporting is
    // not a flood; going silent would look exactly like a cleared condition.
    const steps = runCycles(repeat(RESCAN_CYCLE, UNPRODUCTIVE_THRESHOLD + 2));

    expect(
      steps
        .slice(UNPRODUCTIVE_THRESHOLD - 1)
        .map((step) => step.unproductiveRescan),
    ).toEqual([
      {
        unproductiveCycles: UNPRODUCTIVE_THRESHOLD,
        decisionsProcessed: RESCAN_CYCLE.skipped,
        decisionsWritten: 0,
      },
      {
        unproductiveCycles: UNPRODUCTIVE_THRESHOLD + 1,
        decisionsProcessed: RESCAN_CYCLE.skipped,
        decisionsWritten: 0,
      },
      {
        unproductiveCycles: UNPRODUCTIVE_THRESHOLD + 2,
        decisionsProcessed: RESCAN_CYCLE.skipped,
        decisionsWritten: 0,
      },
    ]);
  });

  test("a slow but productive adapter is never throttled", () => {
    // The correctness constraint on the whole change: a cycle that times out
    // while writing rows must keep the fast cadence, however long it runs.
    const steps = runCycles(repeat(SLOW_PRODUCTIVE_CYCLE, 50));

    expect(steps.filter((step) => step.cadence !== CYCLE_CADENCE.FAST)).toEqual(
      [],
    );
    expect(steps.filter((step) => step.unproductiveRescan !== null)).toEqual(
      [],
    );
  });

  test("any cycle that wrote a row restores the fast cadence, from any history", () => {
    const histories = [
      repeat(RESCAN_CYCLE, UNPRODUCTIVE_THRESHOLD + 2),
      repeat(QUIET_CYCLE, QUIET_THRESHOLD + 2),
      repeat(INCONCLUSIVE_CYCLE, 4),
    ];
    const productive = CYCLES.filter((cycle) => cycle.inserted > 0);

    const throttled = histories.flatMap((history) =>
      productive
        .map((cycle) => lastStep([...history, cycle]))
        .filter((step) => step.cadence !== CYCLE_CADENCE.FAST),
    );

    expect(throttled).toEqual([]);
  });

  test("a quiet source reaches the caught-up cadence as before", () => {
    const steps = runCycles(repeat(QUIET_CYCLE, QUIET_THRESHOLD));

    expect(steps.map((step) => step.cadence)).toEqual([
      ...Array.from({ length: QUIET_THRESHOLD - 1 }, () => CYCLE_CADENCE.FAST),
      CYCLE_CADENCE.CAUGHT_UP,
    ]);
    expect(steps.at(-1)?.unproductiveRescan).toBeNull();
  });

  test("an enumeration crossing empty listings is never parked as caught up", () => {
    // The production defect: a historical walk re-listing a year fetches no
    // decisions per cycle, so three cycles in it took the caught-up cadence
    // and dropped to one page budget a day, with most of the source still
    // ahead of it. No run length may reach that cadence while the cursor
    // keeps moving.
    const steps = runCycles(repeat(ENUMERATION_CYCLE, 50));

    expect(steps.filter((step) => step.cadence !== CYCLE_CADENCE.FAST)).toEqual(
      [],
    );

    const parked = CYCLES.filter(
      (cycle) =>
        cycle.inserted === 0 && cycle.skipped === 0 && cycle.cursorAdvanced,
    ).filter((cycle) =>
      runCycles(repeat(cycle, QUIET_THRESHOLD + 2)).some(
        (step) => step.cadence === CYCLE_CADENCE.CAUGHT_UP,
      ),
    );

    expect(parked).toEqual([]);
  });

  test("an enumeration cycle ends a quiet streak", () => {
    // A walk that reaches new ground after a lull has answered the question
    // the quiet streak was accumulating: the source is not exhausted.
    const step = lastStep([
      ...repeat(QUIET_CYCLE, QUIET_THRESHOLD - 1),
      ENUMERATION_CYCLE,
    ]);

    expect(step.cadence).toBe(CYCLE_CADENCE.FAST);
    expect(step.streaks).toEqual({ quietCycles: 0, unproductiveCycles: 0 });
  });

  test("a quiet cycle ends a re-scan streak", () => {
    // Nothing left to fetch is the source being caught up, not a stall.
    const step = lastStep([
      ...repeat(RESCAN_CYCLE, UNPRODUCTIVE_THRESHOLD),
      QUIET_CYCLE,
    ]);

    expect(step.cadence).toBe(CYCLE_CADENCE.FAST);
    expect(step.streaks).toEqual({ quietCycles: 1, unproductiveCycles: 0 });
  });

  test("a cycle that fetched nothing and ended early holds the re-scan streak", () => {
    // It is evidence of neither state, so it must not silently clear a
    // running re-scan; it does clear the quiet streak, since the source has
    // work outstanding.
    const held = lastStep([
      ...repeat(RESCAN_CYCLE, UNPRODUCTIVE_THRESHOLD - 1),
      INCONCLUSIVE_CYCLE,
      RESCAN_CYCLE,
    ]);
    expect(held.cadence).toBe(CYCLE_CADENCE.UNPRODUCTIVE_BACKOFF);

    const cleared = lastStep([
      ...repeat(QUIET_CYCLE, QUIET_THRESHOLD - 1),
      INCONCLUSIVE_CYCLE,
      QUIET_CYCLE,
    ]);
    expect(cleared.cadence).toBe(CYCLE_CADENCE.FAST);
  });

  test("the signal fires exactly when the cadence is the unproductive backoff", () => {
    const mismatched = CYCLES.flatMap((cycle) =>
      runCycles(repeat(cycle, UNPRODUCTIVE_THRESHOLD + 1)),
    ).filter(
      (step) =>
        (step.unproductiveRescan !== null) !==
        (step.cadence === CYCLE_CADENCE.UNPRODUCTIVE_BACKOFF),
    );

    expect(mismatched).toEqual([]);
  });

  test("every declared cadence is reachable", () => {
    const reached = new Set(
      CYCLES.flatMap((cycle) =>
        runCycles(
          repeat(cycle, Math.max(QUIET_THRESHOLD, UNPRODUCTIVE_THRESHOLD)),
        ),
      ).map((step) => step.cadence),
    );

    expect([...reached].toSorted()).toEqual(
      Object.values(CYCLE_CADENCE).toSorted(),
    );
  });
});

describe("stepStallAlert", () => {
  const THRESHOLD = 5;

  /** Fold a progress sequence, returning every step in order. */
  const runStalls = (verdicts: readonly boolean[]): StallAlertStep[] => {
    let state: StallAlertState = INITIAL_STALL_ALERT;
    return verdicts.map((madeProgress) => {
      const step = stepStallAlert(state, madeProgress, THRESHOLD);
      state = step.state;
      return step;
    });
  };

  test("a long outage logs every crossing but captures exactly once", () => {
    const steps = runStalls(Array.from({ length: THRESHOLD * 3 }, () => false));

    const sustained = steps.filter((step) => step.sustained !== null);
    expect(sustained).toHaveLength(3);
    expect(sustained.map((step) => step.sustained)).toEqual([
      THRESHOLD,
      THRESHOLD,
      THRESHOLD,
    ]);
    expect(steps.filter((step) => step.capture)).toHaveLength(1);
    expect(steps.findIndex((step) => step.capture)).toBe(THRESHOLD - 1);
    expect(steps.at(-1)?.state.captured).toBe(true);
  });

  test("below the threshold nothing is signalled", () => {
    const steps = runStalls(Array.from({ length: THRESHOLD - 1 }, () => false));

    expect(steps.every((step) => step.sustained === null)).toBe(true);
    expect(steps.every((step) => !step.capture)).toBe(true);
  });

  test("progress re-arms the capture for the next episode", () => {
    const outage = Array.from({ length: THRESHOLD }, () => false);
    const steps = runStalls([...outage, true, ...outage]);

    expect(steps.filter((step) => step.capture)).toHaveLength(2);
    expect(steps.at(THRESHOLD)?.state).toEqual(INITIAL_STALL_ALERT);
  });

  test("intermittent progress keeps the streak from accumulating", () => {
    const flapping = Array.from(
      { length: THRESHOLD * 4 },
      (_, i) => i % 2 === 0,
    );
    const steps = runStalls(flapping);

    expect(steps.every((step) => step.sustained === null)).toBe(true);
    expect(steps.every((step) => !step.capture)).toBe(true);
  });
});

describe("stalled-source causes", () => {
  const THRESHOLD = 5;
  const stoppedCycle = (stopKind: IngestionStopKind): CycleResult => ({
    outcome: CYCLE_OUTCOME.FAILED,
    stopKind,
    inserted: 0,
    skipped: 0,
    pagesProcessed: 0,
    cursorAdvanced: false,
  });

  const runHealthCycles = (cycles: readonly CycleResult[]) => {
    let stallAlert: StallAlertState = INITIAL_STALL_ALERT;
    const stalledAdapters = new Map<string, IngestionStopKind>();
    return cycles.map((cycle) => {
      const { stall } = stepAdapterCycleHealth({
        adapterKey: "test-source",
        cycle,
        stallAlert,
        stalledAdapters,
        threshold: THRESHOLD,
      });
      stallAlert = stall.state;
      return {
        stall,
        health: ingestionHealthRecord({
          uptimeSec: 1,
          pagesSinceStart: 0,
          activeCycles: 0,
          stalledAdapters,
        }),
      };
    });
  };

  test("every typed cause reaches only its heartbeat count", () => {
    const expectedCounts = {
      source_unreachable: [1, 0, 0, 0, 0],
      publisher_refusal: [0, 1, 0, 0, 0],
      adapter_error: [0, 0, 1, 0, 0],
      deadline: [0, 0, 0, 1, 0],
      internal_error: [0, 0, 0, 0, 1],
    } as const satisfies Record<IngestionStopKind, readonly number[]>;
    for (const stopKind of Object.values(INGESTION_STOP_KIND)) {
      const steps = runHealthCycles(repeat(stoppedCycle(stopKind), THRESHOLD));
      expect(steps.at(THRESHOLD - 2)?.health.stalledAdapterCount).toBe(0);
      const health = steps.at(-1)?.health;
      expect(health?.stalledAdapterCount).toBe(1);
      expect([
        health?.sourceUnreachableCount,
        health?.publisherRefusalCount,
        health?.adapterStuckCount,
        health?.deadlineCount,
        health?.internalErrorCount,
      ]).toEqual([...expectedCounts[stopKind]]);
    }
  });

  test("the latest cycle updates the cause before another threshold crossing", () => {
    const steps = runHealthCycles([
      ...repeat(
        stoppedCycle(INGESTION_STOP_KIND.SOURCE_UNREACHABLE),
        THRESHOLD,
      ),
      stoppedCycle(INGESTION_STOP_KIND.ADAPTER_ERROR),
    ]);
    expect(steps.at(-2)?.health.sourceUnreachableCount).toBe(1);
    expect(steps.at(-1)?.health).toMatchObject({
      stalledAdapterCount: 1,
      sourceUnreachableCount: 0,
      adapterStuckCount: 1,
      stalledAdapterStopKinds: {
        "test-source": INGESTION_STOP_KIND.ADAPTER_ERROR,
      },
    });
    expect(steps.at(-1)?.stall.sustained).toBeNull();
    expect(steps.filter(({ stall }) => stall.capture)).toHaveLength(1);
  });

  test("durable progress clears the gauge even when the cycle stops", () => {
    const stopped = stoppedCycle(INGESTION_STOP_KIND.PUBLISHER_REFUSAL);
    const steps = runHealthCycles([
      ...repeat(stopped, THRESHOLD),
      { ...stopped, pagesProcessed: 1, cursorAdvanced: true },
    ]);
    expect(steps.at(-1)?.health).toMatchObject({
      stalledAdapterCount: 0,
      publisherRefusalCount: 0,
      stalledAdapterStopKinds: {},
    });
  });

  test("a runner deadline is classified without a pipeline result", () => {
    expect(cycleStopKind(INCONCLUSIVE_CYCLE)).toBe(
      INGESTION_STOP_KIND.DEADLINE,
    );
    expect(
      cycleStopKind({
        ...INCONCLUSIVE_CYCLE,
        outcome: CYCLE_OUTCOME.FAILED,
        stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
      }),
    ).toBe(INGESTION_STOP_KIND.ADAPTER_ERROR);
  });
});

describe("failure backoff by stop kind", () => {
  const SECOND = 1000;
  const HOUR = 60 * 60 * SECOND;
  const ladder = (stopKind: IngestionStopKind | null, cycles: number) =>
    Array.from({ length: cycles }, (_unused, index) =>
      failureBackoffMs({ failures: index + 1, stopKind }),
    );

  test("a transient stop asks again at 5, 10, 20, 40 seconds and then every minute", () => {
    for (const stopKind of [
      INGESTION_STOP_KIND.SOURCE_UNREACHABLE,
      INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
      INGESTION_STOP_KIND.DEADLINE,
      INGESTION_STOP_KIND.INTERNAL_ERROR,
      null,
    ]) {
      expect(ladder(stopKind, 8)).toEqual(
        [5, 10, 20, 40, 60, 60, 60, 60].map((seconds) => seconds * SECOND),
      );
    }
  });

  test("an answer the adapter could not use doubles up to an hour and stays there", () => {
    const delays = ladder(INGESTION_STOP_KIND.ADAPTER_ERROR, 40);
    expect(delays.slice(0, 11)).toEqual(
      [5, 10, 20, 40, 80, 160, 320, 640, 1280, 2560, 3600].map(
        (seconds) => seconds * SECOND,
      ),
    );
    expect(delays.slice(10).every((delayMs) => delayMs === HOUR)).toBe(true);
    // Never shorter than the transient ladder at the same count.
    const transient = ladder(INGESTION_STOP_KIND.SOURCE_UNREACHABLE, 40);
    for (const [index, delayMs] of delays.entries()) {
      expect(delayMs).toBeGreaterThanOrEqual(transient[index] ?? 0);
    }
  });

  test("every stop kind has a ceiling, and a count below one is refused", () => {
    for (const stopKind of Object.values(INGESTION_STOP_KIND)) {
      expect(
        failureBackoffMs({ failures: 1000, stopKind }),
      ).toBeLessThanOrEqual(HOUR);
    }
    for (const failures of [0, -1, 1.5, Number.NaN]) {
      expect(() => failureBackoffMs({ failures, stopKind: null })).toThrow(
        "A failure backoff needs at least one failed cycle",
      );
    }
  });
});
