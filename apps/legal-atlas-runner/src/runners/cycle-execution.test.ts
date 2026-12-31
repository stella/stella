import { panic } from "better-result";
import { describe, expect, mock, test } from "bun:test";

import {
  AdapterFetchError,
  ingestionStopKindOf,
} from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  type FailureRun,
  NO_FAILURE_RUN,
} from "@stll/legal-atlas/failure-backoff";
import {
  CYCLE_HALT_REASON,
  CYCLE_OUTCOME,
  INGESTION_PAUSE_REASON,
  INGESTION_STOP_KIND,
  type IngestionPipelineResult,
  type IngestionStopKind,
  PUBLISHER_HELD_OUTCOME,
} from "@stll/legal-atlas/ingestion-cycle";
import {
  UnusableAnswer,
  unusableAnswerVerdict,
} from "@stll/legal-atlas/unusable-answer";
import { DAY_IN_MS } from "@stll/time";

import { executeIngestionCycle } from "./cycle-execution";
import {
  type CadenceStreaks,
  CYCLE_CADENCE,
  CYCLE_CADENCE_DELAY_MS,
  CYCLE_PRODUCTIVITY,
  cycleMadeProgress,
  type CycleResult,
  INITIAL_CADENCE_STREAKS,
  INITIAL_STALL_ALERT,
  type StallAlertState,
  stepAdapterCycleHealth,
  stepCadence,
  stepLoopWait,
} from "./cycle-progress";
import { createIngestionAlertHealth } from "./ingestion-alert-health";
import { ingestionHealthRecord } from "./ingestion-health";

const emptyPipelineCounts = {
  inserted: 0,
  skipped: 0,
  searchVectorFailures: 0,
  s3UploadFailures: 0,
  pagesProcessed: 0,
};

const pipelineStop = (
  stopKind: IngestionStopKind,
  haltReason = "Page fetch failed",
): IngestionPipelineResult => ({
  ...emptyPipelineCounts,
  nextCursor: "cursor-1",
  outcome: CYCLE_OUTCOME.FAILED,
  haltReason,
  stopKind,
});

/** Health records only cycles that reached the publisher. */
const recordedCycle = (cycle: CycleResult) =>
  cycle.outcome === PUBLISHER_HELD_OUTCOME
    ? panic("Expected a cycle that reached the publisher")
    : cycle;

describe("runner cycle and loop wiring", () => {
  test("a publisher hold carries its deadline without reporting cycle progress", async () => {
    const heldUntilMs = Date.parse("2100-01-01T00:00:00Z");
    const recordPages = mock(() => undefined);
    const describeFailure = mock(() => ({
      stopKind: INGESTION_STOP_KIND.INTERNAL_ERROR,
      message: "Unexpected cycle failure",
    }));
    const execution = await executeIngestionCycle({
      cursorBefore: "cursor-1",
      recordPages,
      describeFailure,
      runPipeline: async () => ({
        outcome: "held",
        heldUntilMs,
        haltReason: null,
        inserted: 0,
        skipped: 0,
        searchVectorFailures: 0,
        s3UploadFailures: 0,
        pagesProcessed: 0,
        nextCursor: "cursor-1",
      }),
    });
    expect(execution.cycle).toMatchObject({ outcome: "held", heldUntilMs });
    expect(cycleMadeProgress(execution.cycle)).toBe(false);
    expect(recordPages).not.toHaveBeenCalled();
    expect(describeFailure).not.toHaveBeenCalled();
    const stallAlert = { noProgressStreak: 2, captured: true };
    const stalledAdapters = new Map<string, IngestionStopKind>([
      ["coe-echr", INGESTION_STOP_KIND.PUBLISHER_REFUSAL],
    ]);
    expect(
      stepAdapterCycleHealth({
        adapterKey: "coe-echr",
        cycle: execution.cycle,
        stallAlert,
        stalledAdapters,
        threshold: 5,
      }).stall,
    ).toEqual({ state: stallAlert, sustained: null, capture: false });
    expect(stalledAdapters.get("coe-echr")).toBe(
      INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    );
    const cadenceStreaks = { quietCycles: 2, unproductiveCycles: 0 };
    expect(stepCadence(cadenceStreaks, execution.cycle)).toMatchObject({
      streaks: cadenceStreaks,
      cadence: "fast",
      unproductiveRescan: null,
    });
  });

  test.each(["pl-tk", "pl-kio", "eu-ecj"])(
    "a 72-hour %s hold records its deadline and is counted as sustained",
    async (adapterKey) => {
      const cooldownUntil = "2026-12-07T12:00:00.000Z";
      const reason = `Publisher refusal holds the session until ${cooldownUntil} (Retry-After: 259200)`;
      const sixHours = 6 * 60 * 60 * 1000;
      let now = Date.parse("2026-12-04T12:00:00.000Z");
      const health = createIngestionAlertHealth({
        now: () => now,
        stallThreshold: 5,
        sourceUnavailableAfterMs: 4 * sixHours,
      });
      for (let poll = 0; poll < 5; poll++) {
        const cursorBefore = poll === 0 ? "previous-row" : "cursor-1";
        const { cycle, errorMessage } = await executeIngestionCycle({
          runPipeline: async () =>
            pipelineStop(
              INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
              poll === 0
                ? reason
                : `Publisher refusal holds the session until ${cooldownUntil}`,
            ),
          cursorBefore,
          recordPages: () => undefined,
          describeFailure: () => {
            throw new Error("Expected a reported publisher refusal");
          },
        });
        expect(errorMessage).toContain(
          `Publisher refusal holds the session until ${cooldownUntil}`,
        );
        if (poll === 0) {
          expect(errorMessage).toBe(reason);
        }
        const step = health.step(adapterKey, recordedCycle(cycle));
        expect(step.stopKind).toBe(INGESTION_STOP_KIND.PUBLISHER_REFUSAL);
        expect(step.disposition).toBe("source_unavailable");
        expect(step.stall.sustained).toBe(poll === 4 ? 5 : null);
        expect(
          health.record({
            uptimeSec: 0,
            pagesSinceStart: 0,
            activeCycles: 0,
          }),
        ).toMatchObject({
          sourceUnavailableCount: 1,
          sustainedSourceUnavailableCount: poll === 4 ? 1 : 0,
          stalledAdapterCount: poll === 4 ? 1 : 0,
        });
        now += sixHours;
      }
    },
  );

  test("escalating new listings while the publisher serves old documents still alarms", async () => {
    const sixHours = 6 * 60 * 60 * 1000;
    let now = Date.parse("2026-12-04T12:00:00.000Z");
    const health = createIngestionAlertHealth({
      now: () => now,
      stallThreshold: 5,
      sourceUnavailableAfterMs: 4 * sixHours,
    });
    for (const attempt of [1, 2, 3, 4, 5, 6]) {
      const { cycle } = await executeIngestionCycle({
        runPipeline: async () => ({
          ...emptyPipelineCounts,
          pagesProcessed: 1,
          outcome: CYCLE_OUTCOME.COMPLETED,
          nextCursor: `after-listing-${attempt}`,
          haltReason: null,
          ...(attempt === 6
            ? {}
            : {
                escalatedListingStopKind:
                  INGESTION_STOP_KIND.SOURCE_UNREACHABLE,
              }),
        }),
        cursorBefore: `before-listing-${attempt}`,
        recordPages: () => undefined,
        describeFailure: () => {
          throw new Error("Escalation completed the listing page");
        },
      });
      const healthStep = health.step("pl-kio", recordedCycle(cycle));
      expect(cycleMadeProgress(cycle)).toBe(attempt === 6);
      expect(healthStep.stall.sustained).toBe(attempt === 5 ? 5 : null);
      now += sixHours;
    }
  });

  test("an ordinary listing-only cycle and caught-up NSS keep their normal progress", async () => {
    for (const cursorAdvanced of [true, false]) {
      expect(
        cycleMadeProgress({
          outcome: CYCLE_OUTCOME.COMPLETED,
          pagesProcessed: 1,
          inserted: cursorAdvanced ? 1 : 0,
          skipped: 0,
          cursorAdvanced,
        }),
      ).toBe(true);
    }
  });

  test("a walk that starts over reaches the runner's cadence", async () => {
    const { cycle } = await executeIngestionCycle({
      runPipeline: async () => ({
        ...emptyPipelineCounts,
        inserted: 2,
        skipped: 98,
        pagesProcessed: 3,
        outcome: CYCLE_OUTCOME.COMPLETED,
        haltReason: null,
        nextCursor: "recent:0",
        restartedWalk: "recent",
      }),
      cursorBefore: "recent:200",
      recordPages: () => undefined,
      describeFailure: () => {
        throw new Error("Resolved pipeline must not classify a failure");
      },
    });

    expect(stepCadence(INITIAL_CADENCE_STREAKS, cycle).cadence).toBe(
      CYCLE_CADENCE.WALK_RESTART,
    );
  });

  test("two held checkpoints wait for scheduled cycles and the third failure continues their stall", async () => {
    const stalledAdapters = new Map<string, IngestionStopKind>();
    let stallAlert: StallAlertState = INITIAL_STALL_ALERT;
    let streaks: CadenceStreaks = INITIAL_CADENCE_STREAKS;
    const stopKind = INGESTION_STOP_KIND.ADAPTER_ERROR;
    const deferred = (
      cursorBefore: string,
      nextCursor: string,
    ): IngestionPipelineResult => ({
      ...emptyPipelineCounts,
      outcome: CYCLE_OUTCOME.COMPLETED,
      haltReason: null,
      nextCursor,
      holdCheckpoint: { cursorBefore, stopKind },
    });
    const record = async (
      cursorBefore: string,
      result: IngestionPipelineResult,
    ) => {
      const { cycle } = await executeIngestionCycle({
        runPipeline: async () => result,
        cursorBefore,
        recordPages: () => undefined,
        describeFailure: () => {
          throw new Error("Resolved pipeline must not classify a failure");
        },
      });
      expect(cycle.cursorAdvanced).toBe(false);
      const cadence = stepCadence(streaks, cycle);
      streaks = cadence.streaks;
      const step = stepAdapterCycleHealth({
        adapterKey: "cz-nss",
        cycle,
        stallAlert,
        stalledAdapters,
        threshold: 5,
      });
      expect(step.madeProgress).toBe(false);
      expect(step.stopKind).toBe(stopKind);
      stallAlert = step.stall.state;
      return cadence;
    };

    const first = await record("day:0", deferred("day:0", "attempt-1"));
    expect(first.productivity).toBe(CYCLE_PRODUCTIVITY.INCONCLUSIVE);
    expect(CYCLE_CADENCE_DELAY_MS[first.cadence]).toBe(3_600_000);
    expect(stallAlert.noProgressStreak).toBe(1);

    const second = await record(
      "attempt-1",
      deferred("attempt-1", "attempt-2"),
    );
    expect(second.cadence).toBe(CYCLE_CADENCE.UNPRODUCTIVE_BACKOFF);
    expect(stallAlert.noProgressStreak).toBe(2);

    await record("attempt-2", {
      ...pipelineStop(stopKind),
      nextCursor: "attempt-2",
    });
    expect(stallAlert.noProgressStreak).toBe(3);
  });

  test("pipeline stop kinds reach the live loop's latest stalled-source bucket", async () => {
    const stalledAdapters = new Map<string, IngestionStopKind>();
    let stallAlert: StallAlertState = INITIAL_STALL_ALERT;
    const run = async (runPipeline: () => Promise<IngestionPipelineResult>) => {
      const execution = await executeIngestionCycle({
        runPipeline,
        cursorBefore: "cursor-1",
        recordPages: () => undefined,
        describeFailure: () => {
          throw new Error("Resolved pipeline must not classify a failure");
        },
      });
      const step = stepAdapterCycleHealth({
        adapterKey: "test-source",
        cycle: execution.cycle,
        stallAlert,
        stalledAdapters,
        threshold: 5,
      });
      stallAlert = step.stall.state;
      return ingestionHealthRecord({
        uptimeSec: 1,
        pagesSinceStart: 0,
        activeCycles: 0,
        stalledAdapters,
      });
    };
    for (let cycle = 0; cycle < 5; cycle++) {
      await run(async () =>
        pipelineStop(INGESTION_STOP_KIND.SOURCE_UNREACHABLE),
      );
    }
    const health = await run(async () =>
      pipelineStop(INGESTION_STOP_KIND.ADAPTER_ERROR),
    );
    expect(health).toMatchObject({
      stalledAdapterCount: 1,
      sourceUnreachableCount: 0,
      adapterStuckCount: 1,
      stalledAdapterStopKinds: {
        "test-source": INGESTION_STOP_KIND.ADAPTER_ERROR,
      },
    });
    const identity = await run(async () =>
      pipelineStop(INGESTION_STOP_KIND.DETAIL_IDENTITY_FAILURE),
    );
    expect(identity).toMatchObject({
      stalledAdapterCount: 1,
      adapterStuckCount: 1,
      stalledAdapterStopKinds: {
        "test-source": INGESTION_STOP_KIND.DETAIL_IDENTITY_FAILURE,
      },
    });
    const recovered = await run(async () => ({
      ...pipelineStop(INGESTION_STOP_KIND.INTERNAL_ERROR),
      pagesProcessed: 1,
      nextCursor: "cursor-2",
    }));
    expect(recovered.stalledAdapterCount).toBe(0);
  });

  test("an allowance pause preserves its typed reason and cursor without a health failure", async () => {
    const execution = await executeIngestionCycle({
      runPipeline: async () => ({
        outcome: CYCLE_OUTCOME.PAUSED,
        pauseReason: INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
        inserted: 1,
        skipped: 0,
        searchVectorFailures: 0,
        s3UploadFailures: 0,
        pagesProcessed: 0,
        nextCursor: "cursor-1",
        haltReason: "An operator-facing allowance message",
      }),
      cursorBefore: "cursor-1",
      recordPages: () => undefined,
      describeFailure: () => {
        throw new Error("A pause must not classify a failure");
      },
    });
    expect(execution.errorMessage).toBeNull();
    expect(execution.cycle).toEqual({
      outcome: CYCLE_OUTCOME.PAUSED,
      pauseReason: INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
      inserted: 1,
      skipped: 0,
      pagesProcessed: 0,
      cursorAdvanced: false,
    });
    const stalledAdapters = new Map([
      ["test-source", INGESTION_STOP_KIND.ADAPTER_ERROR],
    ]);
    const step = stepAdapterCycleHealth({
      adapterKey: "test-source",
      cycle: execution.cycle,
      stallAlert: { noProgressStreak: 4, captured: true },
      stalledAdapters,
      threshold: 5,
    });
    expect(step.stopKind).toBeNull();
    expect(step.stall.capture).toBe(false);
    expect(step.stall.sustained).toBeNull();
    expect(step.madeProgress).toBe(false);
    expect(stalledAdapters.size).toBe(0);
  });

  test("a classified thrown pipeline error reaches the same loop health transition", async () => {
    const failure = new Error("Publisher unavailable");
    const classified: unknown[] = [];
    const stalledAdapters = new Map<string, IngestionStopKind>();
    const execution = await executeIngestionCycle({
      runPipeline: async () => {
        throw failure;
      },
      cursorBefore: null,
      recordPages: () => undefined,
      describeFailure: (cause) => {
        classified.push(cause);
        return {
          stopKind: INGESTION_STOP_KIND.SOURCE_UNREACHABLE,
          message: failure.message,
        };
      },
    });
    expect(classified).toEqual([failure]);
    expect(execution.errorMessage).toBe(failure.message);
    stepAdapterCycleHealth({
      adapterKey: "test-source",
      cycle: execution.cycle,
      stallAlert: INITIAL_STALL_ALERT,
      stalledAdapters,
      threshold: 1,
    });
    expect(
      ingestionHealthRecord({
        uptimeSec: 1,
        pagesSinceStart: 0,
        activeCycles: 0,
        stalledAdapters,
      }),
    ).toMatchObject({ sourceUnreachableCount: 1, adapterStuckCount: 0 });
  });

  test("internal DB exceptions and cycle deadlines keep different kinds", async () => {
    const internal = await executeIngestionCycle({
      runPipeline: async () => {
        throw new Error("DB write expired");
      },
      cursorBefore: null,
      recordPages: () => undefined,
      describeFailure: () => ({
        stopKind: INGESTION_STOP_KIND.INTERNAL_ERROR,
        message: "DB write expired",
      }),
    });
    expect(internal.cycle.stopKind).toBe(INGESTION_STOP_KIND.INTERNAL_ERROR);
    const deadline = await executeIngestionCycle({
      runPipeline: async () => ({
        inserted: 0,
        skipped: 0,
        searchVectorFailures: 0,
        s3UploadFailures: 0,
        pagesProcessed: 0,
        nextCursor: "cursor-1",
        outcome: CYCLE_OUTCOME.TIMEOUT,
        stopKind: INGESTION_STOP_KIND.DEADLINE,
        haltReason: CYCLE_HALT_REASON.TIMEOUT,
      }),
      cursorBefore: "cursor-1",
      recordPages: () => undefined,
      describeFailure: () => {
        throw new Error("Resolved pipeline must not classify a failure");
      },
    });
    expect(deadline.cycle.stopKind).toBe(INGESTION_STOP_KIND.DEADLINE);
  });
});

describe("the adapter loop's wait after failed cycles", () => {
  const HOUR_MS = 60 * 60 * 1000;
  // The shared page reader read the served answer and found it unusable.
  const unusableAnswer = (): IngestionPipelineResult => ({
    ...emptyPipelineCounts,
    nextCursor: "cursor-1",
    outcome: CYCLE_OUTCOME.FAILED,
    haltReason: "Page fetch failed",
    stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
    unusableAnswer: unusableAnswerVerdict(),
  });
  // An adapter error the page reader did not classify, such as an empty
  // body or a 404.
  const unclassified = () => pipelineStop(INGESTION_STOP_KIND.ADAPTER_ERROR);
  const unavailable = () =>
    new AdapterFetchError({
      adapterKey: "test-source",
      cursor: "cursor-1",
      httpStatus: 503,
      message: "unavailable",
    });

  /**
   * Loop rounds on a fake clock: each cycle ends on the next pipeline
   * result, or throws the next error.
   */
  const waitsAfterFailures = async (
    endings: readonly (IngestionPipelineResult | Error)[],
    start: FailureRun = NO_FAILURE_RUN,
  ) => {
    let run = start;
    const waits: number[] = [];
    for (const ending of endings) {
      const execution = await executeIngestionCycle({
        runPipeline: async () => {
          if (ending instanceof Error) {
            throw ending;
          }
          return ending;
        },
        cursorBefore: "cursor-1",
        recordPages: () => undefined,
        // The runner's own classification of a thrown cycle.
        describeFailure: (cause) => ({
          stopKind: ingestionStopKindOf(cause),
          message: String(cause),
        }),
      });
      const wait = stepLoopWait({
        run,
        pass: { type: "cycle", cycle: execution.cycle },
        cadenceDelayMs: CYCLE_CADENCE_DELAY_MS[CYCLE_CADENCE.FAST],
      });
      run = wait.run;
      waits.push(wait.delayMs);
    }
    return { waits, run };
  };
  const repeated = (
    ending: () => IngestionPipelineResult | Error,
    count: number,
  ) => Array.from({ length: count }, ending);
  const alternating = (count: number) =>
    Array.from({ length: count }, (_unused, index) =>
      index % 2 === 0 ? unavailable() : unusableAnswer(),
    );

  test("an answer the page reader found unusable backs off until it waits an hour", async () => {
    const { waits } = await waitsAfterFailures(repeated(unusableAnswer, 14));
    expect(waits.slice(0, 3)).toEqual([10_000, 20_000, 40_000]);
    expect(waits.indexOf(HOUR_MS)).toBe(9);
    expect(waits.slice(9)).toEqual([
      HOUR_MS,
      HOUR_MS,
      HOUR_MS,
      HOUR_MS,
      HOUR_MS,
    ]);
    // About 85 minutes of doubling before the hourly wait holds.
    const elapsed = waits.slice(0, 9).reduce((sum, wait) => sum + wait, 0);
    expect(elapsed).toBe(5110 * 1000);
  });

  test("an unreachable publisher keeps being asked within a minute", async () => {
    const { waits } = await waitsAfterFailures(repeated(unavailable, 14));
    expect(waits.slice(0, 4)).toEqual([10_000, 20_000, 40_000, 60_000]);
    expect(Math.max(...waits)).toBe(60_000);
  });

  test("an adapter error the page reader did not classify keeps the minute ceiling", async () => {
    const { waits } = await waitsAfterFailures(repeated(unclassified, 14));
    expect(Math.max(...waits)).toBe(60_000);
    const thrown = await waitsAfterFailures(
      repeated(
        () =>
          new AdapterFetchError({
            adapterKey: "test-source",
            cursor: "cursor-1",
            httpStatus: 404,
            message: "not found",
          }),
        14,
      ),
    );
    expect(thrown.waits.length).toBe(14);
    expect(Math.max(...thrown.waits)).toBe(60_000);
  });

  test("a verdict the mint did not make keeps the minute ceiling", async () => {
    // Built on the verdict's prototype, past its type: it looks like one.
    const imitation: UnusableAnswer = Object.create(UnusableAnswer.prototype);
    expect(imitation).toBeInstanceOf(UnusableAnswer);
    const { waits } = await waitsAfterFailures(
      repeated(() => ({ ...unusableAnswer(), unusableAnswer: imitation }), 14),
    );
    expect(Math.max(...waits)).toBe(60_000);
  });

  test("a change of class never shortens the wait below the run's transient ladder", async () => {
    const afterUnavailable = await waitsAfterFailures([
      ...repeated(unavailable, 10),
      unusableAnswer(),
    ]);
    expect(afterUnavailable.waits.at(-1)).toBe(60_000);
    expect(afterUnavailable.run).toEqual({
      failures: 11,
      failureClass: "unusable",
      classFailures: 1,
    });
    // An unusable answer climbs past a minute only while it repeats.
    const repeating = await waitsAfterFailures(
      repeated(unusableAnswer, 4),
      afterUnavailable.run,
    );
    expect(repeating.waits).toEqual([60_000, 60_000, 80_000, 160_000]);
    const afterUnusable = await waitsAfterFailures([
      ...repeated(unusableAnswer, 10),
      unavailable(),
    ]);
    expect(afterUnusable.waits.at(-2)).toBe(HOUR_MS);
    expect(afterUnusable.waits.at(-1)).toBe(60_000);
  });

  test("classes alternating every cycle still reach the minute and stay there", async () => {
    const { waits } = await waitsAfterFailures(alternating(14));
    expect(waits.slice(0, 4)).toEqual([10_000, 20_000, 40_000, 60_000]);
    expect(waits.slice(3).every((delayMs) => delayMs === 60_000)).toBe(true);
  });

  test("a load-governor yield keeps the run and waits its cadence", async () => {
    const { run } = await waitsAfterFailures(repeated(unusableAnswer, 6));
    const yielded = stepLoopWait({
      run,
      pass: {
        type: "cycle",
        cycle: {
          outcome: CYCLE_OUTCOME.PAUSED,
          pauseReason: INGESTION_PAUSE_REASON.LOAD_GOVERNOR_YIELD,
          inserted: 0,
          skipped: 0,
          pagesProcessed: 0,
          cursorAdvanced: false,
        },
      },
      cadenceDelayMs: 7000,
    });
    expect(yielded).toEqual({ run, delayMs: 7000 });
    const next = await waitsAfterFailures([unusableAnswer()], yielded.run);
    // The seventh unusable answer in the run: 10 s doubled six times.
    expect(next.waits).toEqual([640 * 1000]);
    // Any other pause ends the run.
    const allowance = stepLoopWait({
      run,
      pass: {
        type: "cycle",
        cycle: {
          outcome: CYCLE_OUTCOME.PAUSED,
          pauseReason: INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
          inserted: 0,
          skipped: 0,
          pagesProcessed: 0,
          cursorAdvanced: false,
        },
      },
      cadenceDelayMs: 7000,
    });
    expect(allowance).toEqual({ run: NO_FAILURE_RUN, delayMs: 7000 });
  });

  test("a cycle that stores a page ends the run and waits its cadence", () => {
    const recovered = stepLoopWait({
      run: { failures: 6, failureClass: "unusable", classFailures: 6 },
      pass: {
        type: "cycle",
        cycle: {
          outcome: CYCLE_OUTCOME.FAILED,
          stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
          unusableAnswer: unusableAnswerVerdict(),
          inserted: 3,
          skipped: 0,
          pagesProcessed: 1,
          cursorAdvanced: true,
        },
      },
      cadenceDelayMs: 7000,
    });
    expect(recovered).toEqual({ run: NO_FAILURE_RUN, delayMs: 7000 });
  });

  test("a source another task holds is retried promptly and keeps the run", () => {
    const run: FailureRun = {
      failures: 6,
      failureClass: "unusable",
      classFailures: 6,
    };
    expect(
      stepLoopWait({ run, pass: { type: "lease-busy" }, cadenceDelayMs: 7000 }),
    ).toEqual({ run, delayMs: 5000 });
  });

  test("a publisher hold keeps the run and waits until it lifts, within the fast and caught-up delays", () => {
    const run: FailureRun = {
      failures: 2,
      failureClass: "transient",
      classFailures: 2,
    };
    const waitFor = (heldForMs: number) =>
      stepLoopWait({
        run,
        pass: { type: "publisher-held", heldForMs },
        cadenceDelayMs: 7000,
      });
    expect(waitFor(90_000)).toEqual({ run, delayMs: 90_000 });
    // A hold that has just lifted, or lifted already, waits the fast cadence.
    expect(waitFor(1000)).toEqual({ run, delayMs: 5000 });
    expect(waitFor(-30_000)).toEqual({ run, delayMs: 5000 });
    // A hold longer than a day is looked at again after the caught-up delay.
    expect(waitFor(3 * DAY_IN_MS)).toEqual({ run, delayMs: DAY_IN_MS });
  });
});
