import { describe, expect, test } from "bun:test";

import {
  AdapterFetchError,
  ingestionStopKindOf,
} from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  CYCLE_HALT_REASON,
  CYCLE_OUTCOME,
  INGESTION_PAUSE_REASON,
  INGESTION_STOP_KIND,
  type IngestionPipelineResult,
  type IngestionStopKind,
} from "@stll/legal-atlas/ingestion-cycle";

import { executeIngestionCycle } from "./cycle-execution";
import {
  type CadenceStreaks,
  CYCLE_CADENCE,
  CYCLE_CADENCE_DELAY_MS,
  CYCLE_PRODUCTIVITY,
  type FailureRun,
  INITIAL_CADENCE_STREAKS,
  INITIAL_STALL_ALERT,
  NO_FAILURE_RUN,
  type StallAlertState,
  stepAdapterCycleHealth,
  stepCadence,
  stepLoopWait,
} from "./cycle-progress";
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
): IngestionPipelineResult => ({
  ...emptyPipelineCounts,
  nextCursor: "cursor-1",
  outcome: CYCLE_OUTCOME.FAILED,
  haltReason: "Page fetch failed",
  stopKind,
});

describe("runner cycle and loop wiring", () => {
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
  // The reader that owns a served answer classified it as unusable.
  const unusableAnswer = () =>
    new AdapterFetchError({
      adapterKey: "test-source",
      cursor: "cursor-1",
      httpStatus: 200,
      message: "served a page the adapter could not read",
      stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
    });
  const unavailable = () =>
    new AdapterFetchError({
      adapterKey: "test-source",
      cursor: "cursor-1",
      httpStatus: 503,
      message: "unavailable",
    });

  /** Loop rounds on a fake clock, each cycle failing with the next error. */
  const waitsAfterFailures = async (
    errors: readonly Error[],
    start: FailureRun = NO_FAILURE_RUN,
  ) => {
    let run = start;
    const waits: number[] = [];
    for (const error of errors) {
      const execution = await executeIngestionCycle({
        runPipeline: async () => {
          throw error;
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
  const repeated = (error: () => Error, count: number) =>
    Array.from({ length: count }, error);

  test("an answer the adapter cannot use backs off until it waits an hour", async () => {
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
    expect(Math.max(...waits)).toBe(60_000);
  });

  test("a served answer the boundary alone reads keeps the transient wait", async () => {
    const { waits } = await waitsAfterFailures(
      repeated(
        () =>
          new AdapterFetchError({
            adapterKey: "test-source",
            cursor: "cursor-1",
            httpStatus: 200,
            message: "served an empty page",
          }),
        14,
      ),
    );
    expect(Math.max(...waits)).toBe(60_000);
  });

  test("a change of class starts the new class's ladder at its first wait", async () => {
    const afterOutage = await waitsAfterFailures([
      ...repeated(unavailable, 10),
      unusableAnswer(),
    ]);
    expect(afterOutage.waits.at(-1)).toBe(10_000);
    expect(afterOutage.run).toEqual({ failures: 1, failureClass: "unusable" });
    const afterUnusable = await waitsAfterFailures([
      ...repeated(unusableAnswer, 10),
      unavailable(),
    ]);
    expect(afterUnusable.waits.at(-2)).toBe(HOUR_MS);
    expect(afterUnusable.waits.at(-1)).toBe(10_000);
    // Back to the first class: its ladder starts again too.
    const flipBack = await waitsAfterFailures(
      [unusableAnswer()],
      afterUnusable.run,
    );
    expect(flipBack.waits).toEqual([10_000]);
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
      run: { failures: 6, failureClass: "unusable" },
      pass: {
        type: "cycle",
        cycle: {
          outcome: CYCLE_OUTCOME.FAILED,
          stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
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
    const run: FailureRun = { failures: 6, failureClass: "unusable" };
    expect(
      stepLoopWait({ run, pass: { type: "lease-busy" }, cadenceDelayMs: 7000 }),
    ).toEqual({ run, delayMs: 5000 });
  });
});
