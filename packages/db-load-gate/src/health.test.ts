import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  afterStatementTimeout,
  type BatchState,
  combine,
  decideStart,
  decideWhileRunning,
  defaultConfig,
  type HealthSignalKind,
  initialBatchState,
  isHeldTooLong,
  nextBatch,
  type Signal,
  STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP,
  type StatementTimeoutOptions,
  validateConfig,
} from "./health";

const classifyReading = (value: number | null): HealthSignalKind => {
  if (value === null) {
    return "unknown";
  }
  if (value < 40) {
    return "stop";
  }
  if (value < 70) {
    return "degraded";
  }
  return "normal";
};
const reading = (
  value: number | null,
  kind: HealthSignalKind = classifyReading(value),
): Signal => ({
  indicator: "ebs_balance",
  kind,
  value,
  threshold: 40,
  observedAt: value === null ? null : "2026-01-01T00:00:00.000Z",
  reason: "test reading",
});
const valueByKind = {
  normal: 100,
  degraded: 50,
  stop: 10,
  unknown: null,
  not_configured: null,
} as const satisfies Record<HealthSignalKind, number | null>;
const verdict = (kind: HealthSignalKind) =>
  combine([reading(valueByKind[kind], kind)]);
const state = (): BatchState => ({
  ...initialBatchState(),
  size: 1000,
  sleepMs: 1000,
});
const clock = () => 100_000;
/** A timeout of a batch that ran at the size of the state it was admitted from. */
const timedOutAt = ({
  state: admittedFrom,
  ranSize = admittedFrom.size,
  ...rest
}: Omit<StatementTimeoutOptions, "admittedFrom" | "ranSize"> & {
  state: BatchState;
  ranSize?: number;
}) => afterStatementTimeout({ ...rest, admittedFrom, ranSize });
const advance = (kind: HealthSignalKind, duration: number | null = 1000) =>
  nextBatch({
    state: state(),
    verdict: verdict(kind),
    lastDurationMs: duration,
    config: defaultConfig,
    clock,
  });
const kinds = ["normal", "degraded", "unknown", "stop"] as const;

// Every decision is a record the caller can log without losing metric numbers.
const expectLogged = (
  record:
    | ReturnType<typeof decideStart>
    | ReturnType<typeof decideWhileRunning>
    | ReturnType<typeof nextBatch>
    | ReturnType<typeof afterStatementTimeout>,
) => {
  expect(record.config.hardFloor).toBeNumber();
  expect(record.config.startFloor).toBeNumber();
  for (const signal of record.verdict.signals) {
    expect(signal).toHaveProperty("value");
    expect(signal).toHaveProperty("threshold");
    expect(signal).toHaveProperty("observedAt");
    expect(signal.reason.length).toBeGreaterThan(0);
  }
  const serialized = JSON.stringify(record);
  expect(JSON.parse(serialized)).toEqual(record);
};

describe("fail-closed start decisions", () => {
  test("empty indicators cannot start", () => {
    const result = decideStart(combine([]), "index_build", defaultConfig);
    expect(result.decision).toBe("wait");
    expectLogged(result);
  });
  for (const kind of kinds) {
    for (const work of ["index_build", "backfill_batch"] as const) {
      test(`${work} with ${kind}`, () => {
        const result = decideStart(verdict(kind), work, defaultConfig);
        expect(result.decision).toBe(
          kind === "normal" ||
            (kind === "degraded" && work === "backfill_batch")
            ? "start"
            : "wait",
        );
        expectLogged(result);
      });
    }
  }
  test("combination is permutation independent and worst wins", async () => {
    await assertProperty(
      "combination is permutation independent and worst wins",
      fc.property(fc.array(fc.constantFrom(...kinds)), (sequence) => {
        const signals = sequence.map((kind) => reading(50, kind));
        const result = combine(signals);
        expect(result.kind).toBe(combine(signals.toReversed()).kind);
        let expected: HealthSignalKind = "normal";
        if (sequence.includes("degraded")) {
          expected = "degraded";
        }
        if (sequence.includes("unknown") || sequence.length === 0) {
          expected = "unknown";
        }
        if (sequence.includes("stop")) {
          expected = "stop";
        }
        expect(result.kind).toBe(expected);
      }),
      {},
    );
  });
  test("any index metric sequence starts only above the configured floor", async () => {
    await assertProperty(
      "any index metric sequence starts only above the configured floor",
      fc.property(
        fc.integer({ min: 1, max: 100 }),
        fc.array(fc.option(fc.integer({ min: 0, max: 100 }), { nil: null })),
        (floor, values) => {
          const config = { ...defaultConfig, startFloor: floor, hardFloor: 0 };
          for (const value of values) {
            let kind: HealthSignalKind = "normal";
            if (value === null) {
              kind = "unknown";
            } else if (value < floor) {
              kind = "degraded";
            }
            const signal = reading(value, kind);
            const result = decideStart(
              combine([signal]),
              "index_build",
              config,
            );
            expect(result.decision).toBe(
              value !== null && value >= floor ? "start" : "wait",
            );
            expectLogged(result);
          }
        },
      ),
      {},
    );
  });
});

describe("critical readings cancel only consecutively", () => {
  const cases = [
    { values: [], expected: "continue" },
    { values: [10], expected: "continue" },
    { values: [10, 20], expected: "cancel" },
    { values: [10, null], expected: "continue" },
    { values: [null, 10], expected: "continue" },
    { values: [10, 40], expected: "continue" },
    { values: [10, 90, 10], expected: "continue" },
    { values: [90, 10, 20], expected: "cancel" },
  ] as const;
  for (const { values, expected } of cases) {
    test(`${values.join(",")} => ${expected}`, () => {
      const result = decideWhileRunning(
        values.map((value) => reading(value)),
        defaultConfig,
      );
      expect(result.decision).toBe(expected);
      expectLogged(result);
    });
  }
  test("configured hard floor uses a strict comparison", () => {
    const config = { ...defaultConfig, hardFloor: 65 };
    for (const [value, expected] of [
      [64, "cancel"],
      [65, "continue"],
      [66, "continue"],
    ] as const) {
      const result = decideWhileRunning([reading(64), reading(value)], config);
      expect(result.decision).toBe(expected);
      expectLogged(result);
    }
  });
  test("unknown resets the critical streak", () => {
    expect(
      decideWhileRunning(
        [reading(10), reading(null), reading(20)],
        defaultConfig,
      ).decision,
    ).toBe("continue");
    expect(
      decideWhileRunning(
        [reading(10), reading(null), reading(20), reading(30)],
        defaultConfig,
      ).decision,
    ).toBe("cancel");
  });
  test("unknown, non-EBS and non-finite observations cannot cancel", () => {
    for (const signal of [
      reading(10, "unknown"),
      reading(Number.NaN),
      reading(Infinity),
      { ...reading(10), indicator: "long_transaction" as const },
    ]) {
      expect(
        decideWhileRunning([reading(10), signal], defaultConfig).decision,
      ).toBe("continue");
    }
  });
  test("for every history cancellation happens on the second real hard-floor reading, independently of progress", async () => {
    await assertProperty(
      "for every history cancellation happens on the second real hard-floor reading, independently of progress",
      fc.property(
        fc.integer({ min: 1, max: 100 }),
        fc.array(fc.option(fc.integer({ min: 0, max: 100 }), { nil: null })),
        fc.record({
          phase: fc.string(),
          blocksDone: fc.nat(),
          blocksTotal: fc.nat(),
        }),
        (floor, values, progress) => {
          const history: Signal[] = [];
          let previousLow = false;
          for (const value of values) {
            history.push(reading(value));
            const config = {
              ...defaultConfig,
              hardFloor: floor,
              startFloor: Math.max(defaultConfig.startFloor, floor),
            };
            const result = decideWhileRunning(history, config, progress);
            const low = value !== null && value < floor;
            expect(result.decision).toBe(
              previousLow && low ? "cancel" : "continue",
            );
            expect(result.decision).toBe(
              decideWhileRunning(history, config).decision,
            );
            expect(result.progress).toEqual(progress);
            expectLogged(result);
            previousLow = low;
          }
        },
      ),
      {},
    );
  });
});

describe("adaptive batch bounds and durable hold", () => {
  test("normal duration smooths and halves sleep", () => {
    const result = nextBatch({
      state: { ...state(), smoothedDurationMs: 1000 },
      verdict: verdict("normal"),
      lastDurationMs: 2000,
      config: defaultConfig,
      clock,
    });
    expect(result.state.smoothedDurationMs).toBe(1400);
    expect(result.size).toBe(715);
    expect(result.sleepMs).toBe(500);
    expectLogged(result);
  });
  test("slow durations shrink at most by half, degraded shrinks once and doubles sleep", () => {
    for (const kind of ["normal", "degraded"] as const) {
      const result = advance(kind, 1_000_000);
      expect(result.size).toBe(500);
      expect(result.sleepMs).toBe(kind === "degraded" ? 2000 : 500);
      expectLogged(result);
    }
  });
  test("growth waits for stable completed batches", () => {
    let current = state();
    for (
      let index = 1;
      index <= defaultConfig.stableBatchesBeforeGrow;
      index++
    ) {
      const result = nextBatch({
        state: current,
        verdict: verdict("normal"),
        lastDurationMs: 1,
        config: defaultConfig,
        clock,
      });
      expect(result.size).toBe(
        index < defaultConfig.stableBatchesBeforeGrow ? 1000 : 1200,
      );
      expectLogged(result);
      current = result.state;
    }
  });
  test("timeouts shrink 0.75 and retry without recording a stable success", () => {
    const result = timedOutAt({
      state: { ...state(), stableBatches: 2 },
      verdict: verdict("normal"),
      config: defaultConfig,
      clock,
    });
    expect(result.action).toBe("run");
    expect(result.state.size).toBe(750);
    expect(result.state.stableBatches).toBe(0);
    expectLogged(result);
  });
  test("consecutive timeouts strictly shrink to the configured minimum, then hold", () => {
    for (const kind of ["normal", "degraded"] as const) {
      for (const minSize of [1, 2, 3, 500]) {
        const config = { ...defaultConfig, minSize };
        const initialSize = Math.max(8, minSize + 1);
        let current = { ...initialBatchState(config), size: initialSize };
        while (current.size > minSize) {
          const result = timedOutAt({
            state: current,
            verdict: verdict(kind),
            config,
            clock,
          });
          expect(result.action).toBe("run");
          expect(result.state.size).toBeGreaterThanOrEqual(minSize);
          expect(result.state.size).toBeLessThan(current.size);
          current = result.state;
        }
        const atMinimum = timedOutAt({
          state: current,
          verdict: verdict(kind),
          config,
          clock,
        });
        expect(atMinimum.action).toBe("hold");
        expect(atMinimum.state).toMatchObject({
          size: minSize,
          holdCause: "statement_timeout",
          holdCount: 1,
          heldSince: clock(),
          holdUntil: clock() + config.holdBackoffMs,
          minSizeTimeouts: 1,
        });
      }
    }
  });
  test("timeouts at the minimum size hold with a doubling backoff, then stop", () => {
    const config = { ...defaultConfig, minSize: 100 };
    let current: BatchState = { ...initialBatchState(config), size: 100 };
    let now = 100_000;
    const holds: number[] = [];
    for (
      let timeout = 1;
      timeout <= STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP;
      timeout++
    ) {
      const at = now;
      const admitted = nextBatch({
        state: current,
        verdict: verdict("normal"),
        lastDurationMs: null,
        config,
        clock: () => at,
      });
      // The run decision clears the hold; the timeout is judged from the
      // state the batch was admitted from, which keeps the count.
      expect(admitted.action).toBe("run");
      expect(admitted.state.holdCount).toBe(0);
      const held = timedOutAt({
        state: current,
        verdict: verdict("normal"),
        config,
        clock: () => at,
      });
      if (held.action !== "hold") {
        throw new Error(`Timeout ${String(timeout)} did not hold`);
      }
      expect(held.state).toMatchObject({
        size: 100,
        holdCause: "statement_timeout",
        holdCount: timeout,
        heldSince: 100_000,
        minSizeTimeouts: timeout,
      });
      holds.push(held.holdUntil - now);
      now = held.holdUntil;
      current = held.state;
    }
    expect(holds).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
    const stopped = timedOutAt({
      state: current,
      verdict: verdict("normal"),
      config,
      clock: () => now,
    });
    // The stop quarantines the batch for the full backoff cap.
    expect(stopped).toMatchObject({
      action: "stop",
      reason: "statement_timeout_at_min_size",
      timeouts: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
      holdUntil: now + config.holdBackoffCapMs,
      state: {
        size: 100,
        holdCause: "statement_timeout",
        heldSince: 100_000,
        holdUntil: now + config.holdBackoffCapMs,
        minSizeTimeouts: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
      },
    });
    // After the quarantine one batch tries: it quarantines again at once if
    // it times out, and a completed one clears everything.
    const later = now + config.holdBackoffCapMs;
    expect(
      timedOutAt({
        state: stopped.state,
        verdict: verdict("normal"),
        config,
        clock: () => later,
      }),
    ).toMatchObject({
      action: "stop",
      holdUntil: later + config.holdBackoffCapMs,
    });
    expect(
      nextBatch({
        state: stopped.state,
        verdict: verdict("normal"),
        lastDurationMs: 500,
        config,
        clock: () => later,
      }).state,
    ).toMatchObject({ holdCause: null, holdUntil: null, minSizeTimeouts: 0 });
  });
  test("a completed batch clears the timeout count; a load hold comes first", () => {
    const config = { ...defaultConfig, minSize: 100 };
    const held = timedOutAt({
      state: { ...initialBatchState(config), size: 100 },
      verdict: verdict("normal"),
      config,
      clock,
    }).state;
    const completed = nextBatch({
      state: held,
      verdict: verdict("normal"),
      lastDurationMs: 500,
      config,
      clock,
    });
    expect(completed.state).toMatchObject({
      holdCount: 0,
      holdCause: null,
      heldSince: null,
      holdUntil: null,
      minSizeTimeouts: 0,
    });
    expect(
      timedOutAt({
        state: completed.state,
        verdict: verdict("normal"),
        config,
        clock,
      }).state.minSizeTimeouts,
    ).toBe(1);
    for (const kind of ["stop", "unknown"] as const) {
      // A verdict that holds as well never shortens the timeout's hold.
      const bothHold = timedOutAt({
        state: held,
        verdict: verdict(kind),
        config,
        clock,
      });
      expect(bothHold.action).toBe("hold");
      expect(bothHold.state.holdCause).toBe("statement_timeout");
      expect(bothHold.state.minSizeTimeouts).toBe(2);
      expect(bothHold.state.holdUntil).toBeGreaterThanOrEqual(
        clock() + 2 * config.holdBackoffMs,
      );
      // A load hold on its own keeps the count.
      const stillHeld = nextBatch({
        state: bothHold.state,
        verdict: verdict(kind),
        lastDurationMs: null,
        config,
        clock,
      });
      expect(stillHeld.action).toBe("hold");
      expect(stillHeld.state.minSizeTimeouts).toBe(2);
    }
  });
  test("a smallest batch admitted out of a load hold whose reading aged holds for its timeout, not the load", () => {
    const config = {
      ...defaultConfig,
      minSize: 100,
      resumeFloor: 60,
      maxStalenessMs: 60_000,
    };
    const admittedAt = 100_000;
    const loadHeld: BatchState = {
      ...initialBatchState(config),
      size: 100,
      holdCount: 3,
      heldSince: admittedAt - 600_000,
      holdCause: "load",
      holdUntil: admittedAt,
      minSizeTimeouts: 1,
    };
    const fresh = {
      kind: "normal" as const,
      signals: [
        { ...reading(80), observedAt: new Date(admittedAt).toISOString() },
      ],
    };
    const admitted = nextBatch({
      state: loadHeld,
      verdict: fresh,
      lastDurationMs: null,
      config,
      clock: () => admittedAt,
    });
    expect(admitted.action).toBe("run");
    // The batch runs past the reading's freshness and times out.
    const timedOut = admittedAt + 2 * config.maxStalenessMs;
    const judged = timedOutAt({
      state: loadHeld,
      verdict: fresh,
      config,
      clock: () => timedOut,
    });
    // The aged reading's load hold runs longer than the second timeout's
    // backoff here; the hold takes the longer one and names the timeout, so
    // the next turn cannot skip it on a fresh reading.
    expect(judged).toMatchObject({
      action: "hold",
      holdUntil: timedOut + 8 * config.holdBackoffMs,
      state: { holdCause: "statement_timeout", minSizeTimeouts: 2 },
    });
    expect(judged.holdUntil).toBeGreaterThan(
      timedOut + 2 * config.holdBackoffMs,
    );
  });
  test("a batch the admission cut to the smallest size holds when it times out", () => {
    const config = { ...defaultConfig, minSize: 100 };
    const admittedFrom: BatchState = {
      ...initialBatchState(config),
      size: 150,
    };
    const admitted = nextBatch({
      state: admittedFrom,
      verdict: verdict("degraded"),
      lastDurationMs: null,
      config,
      clock,
    });
    expect(admitted).toMatchObject({ action: "run", size: 100 });
    expect(
      timedOutAt({
        state: admittedFrom,
        ranSize: admitted.size,
        verdict: verdict("degraded"),
        config,
        clock,
      }),
    ).toMatchObject({
      action: "hold",
      holdUntil: clock() + config.holdBackoffMs,
      state: { size: 100, holdCause: "statement_timeout", minSizeTimeouts: 1 },
    });
  });
  test("a batch that times out on every try stops after a bounded number of timeouts from any size", async () => {
    await assertProperty(
      "a batch that times out on every try stops after a bounded number of timeouts from any size",
      fc.property(
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.array(fc.constantFrom("normal", "degraded", "stop", "unknown"), {
          maxLength: 8,
        }),
        fc.constantFrom("normal", "degraded"),
        (minSize, extra, varying, runnable) => {
          const config = { ...defaultConfig, minSize, maxSize: minSize + 5000 };
          let current: BatchState = {
            ...initialBatchState(config),
            size: minSize + extra,
          };
          // Health varies between tries, and some verdict admits a batch.
          const kindCycle = [...varying, runnable];
          let now = 100_000;
          let timeouts = 0;
          let timeoutsAtMinimum = 0;
          let heldMs = 0;
          // Every admitted batch times out.
          for (let turn = 0; ; turn++) {
            const kind = kindCycle[turn % kindCycle.length] ?? runnable;
            const at = now;
            const admitted = nextBatch({
              state: current,
              verdict: verdict(kind),
              lastDurationMs: null,
              config,
              clock: () => at,
            });
            if (admitted.action === "hold") {
              current = admitted.state;
              now = admitted.holdUntil;
              continue;
            }
            timeouts += 1;
            if (admitted.size === minSize) {
              timeoutsAtMinimum += 1;
            }
            const judged = timedOutAt({
              state: current,
              ranSize: admitted.size,
              verdict: verdict(kind),
              config,
              clock: () => at,
            });
            // The smallest batch never retries without a hold.
            if (admitted.size === minSize && judged.action !== "stop") {
              expect(judged.action).toBe("hold");
              expect(judged.state.holdCause).toBe("statement_timeout");
              expect(judged.state.holdUntil ?? at).toBeGreaterThan(at);
            }
            // Each try at a larger size shrinks the batch by at least a row.
            expect(timeouts).toBeLessThanOrEqual(
              extra + STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
            );
            if (judged.action === "stop") {
              expect(judged.state.size).toBe(minSize);
              expect(judged.timeouts).toBe(timeoutsAtMinimum);
              break;
            }
            if (judged.action === "hold") {
              heldMs += judged.holdUntil - now;
              now = judged.holdUntil;
            } else {
              now += config.batchStatementTimeoutMs;
            }
            current = judged.state;
          }
          expect(timeoutsAtMinimum).toBe(
            STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP + 1,
          );
          expect(heldMs).toBeGreaterThan(0);
        },
      ),
    );
  });
  // Distinct effective minimum, initial and maximum sizes used by the
  // scheduler, online repairs and CLI backfills, plus small CLI overrides.
  test.each([
    [1, 1, 1], // Fixed-size scheduler tasks and background replay.
    [1, 8, 10_000], // Corpus revision sweep.
    [1, 50, 50], // Chat content v3.
    [100, 128, 256], // Population seed.
    [100, 128, 2048], // Entity feature gates.
    [128, 2048, 2048], // Population fold and sitemap touches.
    [50, 250, 1000], // Source redistribution.
    [100, 1000, 1000], // Parsed input and legislation expression IDs.
    [50, 50, 10_000], // Decision date and search history country.
    [100, 200, 10_000], // Delete tasks, chat turn ordinal, document structure and statute slugs.
    [100, 500, 10_000], // VAT, ownership, reconciliation, polarity, list claims, citation counts and roster.
    [100, 1000, 10_000], // Revision walk, corpus seed and retire, and legislation work names.
    [100, 2000, 10_000], // Citation identifiers and source document IDs.
    [100, 5000, 10_000], // Citation authority and keys.
    [100, 100, 10_000], // Property roles and replay preflight.
    [20, 20, 10_000], // Legislation version changes.
    [1, 1, 10_000], // Small CLI overrides clamp the minimum to the initial size.
    [2, 2, 10_000],
    [3, 3, 10_000],
    [4, 4, 10_000],
  ] as const)(
    "timeouts and stable successes recover the initial batch size from bounds %i/%i/%i",
    (minSize, initialSize, maxSize) => {
      const config = { ...defaultConfig, minSize, maxSize };
      for (const kind of ["normal", "degraded"] as const) {
        let current: BatchState = {
          ...initialBatchState(config),
          size: initialSize,
        };
        const timeOut = () =>
          timedOutAt({
            state: current,
            verdict: verdict(kind),
            config,
            clock,
          }).state;
        while (current.size > minSize) {
          const next = timeOut();
          expect(next.size).toBeLessThan(current.size);
          expect(next.size).toBeGreaterThanOrEqual(minSize);
          current = next;
        }
        current = timeOut();
        expect(current.size).toBe(minSize);

        const maxSuccesses =
          initialSize - minSize + config.stableBatchesBeforeGrow;
        for (let completed = 1; completed <= maxSuccesses; completed++) {
          const next = nextBatch({
            state: current,
            verdict: verdict("normal"),
            lastDurationMs: config.targetDurationMs / 2,
            config,
            clock,
          }).state;
          if (
            completed < config.stableBatchesBeforeGrow ||
            current.size === maxSize
          ) {
            expect(next.size).toBe(current.size);
          } else {
            expect(next.size).toBeGreaterThan(current.size);
          }
          expect(next.size).toBeLessThanOrEqual(maxSize);
          current = next;
          if (
            completed >= config.stableBatchesBeforeGrow &&
            current.size >= initialSize
          ) {
            break;
          }
        }
        expect(current.size).toBeGreaterThanOrEqual(initialSize);
      }
    },
  );
  test("holds retain the first timestamp, grow backoff to its cap, and run resets the streak", () => {
    let current = state();
    for (let index = 0; index < 10; index++) {
      const now = 100_000 + index * 1000;
      const result = nextBatch({
        state: current,
        verdict: verdict(index % 2 === 0 ? "stop" : "unknown"),
        lastDurationMs: null,
        config: defaultConfig,
        clock: () => now,
      });
      expect(result.action).toBe("hold");
      expect(result.size).toBe(current.size);
      expect(result.state.heldSince).toBe(100_000);
      expect(result.state.holdUntil).toBe(
        now + Math.min(30_000 * 2 ** index, 1_800_000),
      );
      expectLogged(result);
      current = result.state;
    }
    const resumed = nextBatch({
      state: current,
      verdict: verdict("normal"),
      lastDurationMs: null,
      config: defaultConfig,
      clock,
    });
    expect(resumed.state.heldSince).toBeNull();
    expect(resumed.state.holdUntil).toBeNull();
    expect(resumed.state.holdCount).toBe(0);
    expectLogged(resumed);
  });
  test("batch size and step ratio stay bounded through any health/duration sequence and configured bounds", async () => {
    await assertProperty(
      "batch size and step ratio stay bounded through any health/duration sequence and configured bounds",
      fc.property(
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 100, max: 20_000 }),
        fc.array(
          fc.record({
            kind: fc.constantFrom(...kinds),
            duration: fc.integer({ min: 1, max: 10_000_000 }),
            timeout: fc.boolean(),
          }),
        ),
        (minSize, maxSize, sequence) => {
          const config = { ...defaultConfig, minSize, maxSize };
          let current = initialBatchState(config);
          for (const input of sequence) {
            const result = input.timeout
              ? timedOutAt({
                  state: current,
                  verdict: verdict(input.kind),
                  config,
                  clock,
                })
              : nextBatch({
                  state: current,
                  verdict: verdict(input.kind),
                  lastDurationMs: input.duration,
                  config,
                  clock,
                });
            const { size } = result.state;
            expect(size).toBeGreaterThanOrEqual(minSize);
            expect(size).toBeLessThanOrEqual(maxSize);
            expect(size / current.size).toBeGreaterThanOrEqual(0.5);
            expect(size).toBeLessThanOrEqual(
              Math.max(current.size + 1, Math.floor(current.size * 1.2)),
            );
            if (result.action !== "run") {
              expect(size).toBe(current.size);
            }
            if (result.action === "stop") {
              expect(current.size).toBe(minSize);
            }
            expectLogged(result);
            current = result.state;
          }
        },
      ),
      { numRuns: 300 },
    );
  });
  test("missing duration cannot create evidence of a stable completed batch", () => {
    for (const duration of [null, 0, -1]) {
      const result = advance("normal", duration);
      expect(result.size).toBe(1000);
      expect(result.state.stableBatches).toBe(0);
      expect(result.state.smoothedDurationMs).toBeNull();
      expectLogged(result);
    }
  });
  test("an admission with no new measurement keeps the size a slow batch earned", async () => {
    await assertProperty(
      "an admission with no new measurement keeps the size a slow batch earned",
      fc.property(
        fc.integer({ min: 1, max: 10_000_000 }),
        fc.integer({ min: 1, max: 20 }),
        fc.constantFrom(null, 0, -1),
        (smoothedDurationMs, polls, missing) => {
          let current: BatchState = { ...state(), smoothedDurationMs };
          for (let poll = 0; poll < polls; poll++) {
            const result = nextBatch({
              state: current,
              verdict: verdict("normal"),
              lastDurationMs: missing,
              config: defaultConfig,
              clock,
            });
            expect(result.size).toBe(1000);
            expect(result.state.smoothedDurationMs).toBe(smoothedDurationMs);
            current = result.state;
          }
          // Load and timeouts still shrink without a measurement.
          expect(
            nextBatch({
              state: current,
              verdict: verdict("degraded"),
              lastDurationMs: missing,
              config: defaultConfig,
              clock,
            }).size,
          ).toBe(500);
          expect(
            timedOutAt({
              state: current,
              verdict: verdict("normal"),
              config: defaultConfig,
              clock,
            }).state.size,
          ).toBe(750);
        },
      ),
    );
  });
  test("sleep bounds apply at both ends", () => {
    expect(
      nextBatch({
        state: { ...state(), sleepMs: defaultConfig.minSleepMs },
        verdict: verdict("normal"),
        lastDurationMs: null,
        config: defaultConfig,
        clock,
      }).sleepMs,
    ).toBe(defaultConfig.minSleepMs);
    expect(
      nextBatch({
        state: { ...state(), sleepMs: defaultConfig.maxSleepMs },
        verdict: verdict("degraded"),
        lastDurationMs: null,
        config: defaultConfig,
        clock,
      }).sleepMs,
    ).toBe(defaultConfig.maxSleepMs);
  });
  test("held budget excludes busy windows, overlaps, overnight and DST elapsed time", () => {
    const cases = [
      {
        from: "2026-10-01T04:30:00Z",
        to: "2026-10-01T10:30:00Z",
        windows: defaultConfig.busyWindows,
        eligible: 4.5 * 3_600_000,
      },
      {
        from: "2026-10-01T05:00:00Z",
        to: "2026-10-01T09:00:00Z",
        windows: [
          { start: "06:00", end: "08:00", timeZone: "UTC" },
          { start: "07:00", end: "09:00", timeZone: "UTC" },
        ],
        eligible: 3_600_000,
      },
      {
        from: "2026-10-01T21:00:00Z",
        to: "2026-10-02T03:00:00Z",
        windows: [{ start: "22:00", end: "02:00", timeZone: "UTC" }],
        eligible: 2 * 3_600_000,
      },
      {
        from: "2026-03-29T00:00:00Z",
        to: "2026-03-29T03:00:00Z",
        windows: [{ start: "01:30", end: "03:30", timeZone: "Europe/Prague" }],
        eligible: 2 * 3_600_000,
      },
      {
        from: "2026-10-25T00:00:00Z",
        to: "2026-10-25T03:00:00Z",
        windows: [{ start: "02:15", end: "02:30", timeZone: "Europe/Prague" }],
        eligible: 2.5 * 3_600_000,
      },
    ];
    for (const { from, to, windows, eligible } of cases) {
      const heldSince = Temporal.Instant.from(from).epochMilliseconds;
      const now = Temporal.Instant.from(to).epochMilliseconds;
      const config = {
        ...defaultConfig,
        busyWindows: windows,
        maxHeldMs: eligible,
      };
      expect(isHeldTooLong({ heldSince }, now, config)).toBe(true);
      expect(
        isHeldTooLong({ heldSince }, now, {
          ...config,
          maxHeldMs: eligible + 1,
        }),
      ).toBe(false);
    }
    expect(isHeldTooLong({ heldSince: null }, 1000, defaultConfig)).toBe(false);
    expect(isHeldTooLong({ heldSince: 1000 }, 999, defaultConfig)).toBe(false);
  });
  test("busy-only extension and duplicated windows never consume held budget", async () => {
    await assertProperty(
      "busy-only extension and duplicated windows never consume held budget",
      fc.property(fc.integer({ min: 1, max: 90 * 60_000 }), (extension) => {
        const heldSince = Temporal.Instant.from(
          "2026-10-01T04:30:00Z",
        ).epochMilliseconds;
        const config = {
          ...defaultConfig,
          maxHeldMs: 1,
          busyWindows: [
            ...defaultConfig.busyWindows,
            ...defaultConfig.busyWindows,
          ],
        };
        expect(
          isHeldTooLong({ heldSince }, heldSince + extension, config),
        ).toBe(false);
        expect(
          isHeldTooLong({ heldSince }, heldSince + 90 * 60_000 + 1, config),
        ).toBe(true);
      }),
      {},
    );
  });
  test("held budget matches elapsed nonbusy minutes for arbitrary hold ranges", async () => {
    await assertProperty(
      "held budget matches elapsed nonbusy minutes for arbitrary hold ranges",
      fc.property(
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 1, max: 2880 }),
        (startMinute, durationMinutes) => {
          const epoch = Temporal.Instant.from(
            "2026-10-01T00:00:00Z",
          ).epochMilliseconds;
          let eligibleMinutes = 0;
          for (
            let minute = startMinute;
            minute < startMinute + durationMinutes;
            minute++
          ) {
            const localMinute = minute % 1440;
            if (localMinute < 360 || localMinute >= 480) {
              eligibleMinutes++;
            }
          }
          const heldSince = epoch + startMinute * 60_000;
          const now = heldSince + durationMinutes * 60_000;
          const config = {
            ...defaultConfig,
            busyWindows: [{ start: "06:00", end: "08:00", timeZone: "UTC" }],
          };
          expect(
            isHeldTooLong({ heldSince }, now, {
              ...config,
              maxHeldMs: eligibleMinutes * 60_000 + 1,
            }),
          ).toBe(false);
          if (eligibleMinutes > 0) {
            expect(
              isHeldTooLong({ heldSince }, now, {
                ...config,
                maxHeldMs: eligibleMinutes * 60_000,
              }),
            ).toBe(true);
          }
        },
      ),
      {},
    );
  });
  test("effective growth streak and upper clamp apply to fast healthy batches", async () => {
    for (const [required, completed, expected] of [
      [1, 0, 1200],
      [5, 2, 1000],
    ] as const) {
      const result = nextBatch({
        state: { ...state(), stableBatches: completed },
        verdict: verdict("normal"),
        lastDurationMs: 1,
        clock,
        config: { ...defaultConfig, stableBatchesBeforeGrow: required },
      });
      expect(result.size).toBe(expected);
      expectLogged(result);
    }
    await assertProperty(
      "effective growth streak and upper clamp apply to fast healthy batches",
      fc.property(
        fc.integer({ min: 100, max: 20_000 }),
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 0, max: 10 }),
        (maxSize, required, distance) => {
          const config = {
            ...defaultConfig,
            maxSize,
            stableBatchesBeforeGrow: required,
          };
          let current = {
            ...initialBatchState(config),
            size: Math.max(config.minSize, maxSize - distance),
            stableBatches: required,
          };
          for (let index = 0; index < 12; index++) {
            const result = nextBatch({
              state: current,
              verdict: verdict("normal"),
              lastDurationMs: 1,
              clock,
              config,
            });
            expect(result.size).toBeLessThanOrEqual(maxSize);
            expect(result.size).toBeGreaterThanOrEqual(current.size);
            expect(result.size / current.size).toBeLessThanOrEqual(1.2);
            expectLogged(result);
            current = result.state;
          }
          expect(current.size).toBe(maxSize);
        },
      ),
      {},
    );
  });
});

test("invalid configuration fails before a decision can authorize work", () => {
  const cases = [
    { patch: { targetDurationMs: 0 }, reason: "Health durations" },
    { patch: { maxHeldMs: Number.NaN }, reason: "Health durations" },
    { patch: { startFloor: 39 }, reason: "Health floors" },
    { patch: { hardFloor: -1 }, reason: "Health floors" },
    { patch: { startFloor: 101 }, reason: "Health floors" },
    { patch: { minSize: 0 }, reason: "Batch size bounds" },
    { patch: { minSize: 101, maxSize: 100 }, reason: "Batch size bounds" },
    { patch: { maxSize: 100.5 }, reason: "Batch size bounds" },
    { patch: { minSleepMs: -1 }, reason: "Batch sleep bounds" },
    {
      patch: { minSleepMs: 101, maxSleepMs: 100 },
      reason: "Batch sleep bounds",
    },
    { patch: { stableBatchesBeforeGrow: 0 }, reason: "Stable batch count" },
    { patch: { holdBackoffCapMs: 1 }, reason: "Hold backoff cap" },
    {
      patch: {
        busyWindows: [
          { start: "25:00", end: "08:00", timeZone: "Europe/Prague" },
        ],
      },
      reason: "Busy windows",
    },
    ...["", "Europe/Invalid", "Invalid/Zone"].map((timeZone) => ({
      patch: {
        busyWindows: [
          { start: "06:00", end: "08:00", timeZone: "UTC" },
          { start: "08:00", end: "09:00", timeZone },
        ],
      },
      reason: `Busy windows require a valid time zone: ${timeZone}`,
    })),
  ];
  for (const { patch, reason } of cases) {
    const config = { ...defaultConfig, ...patch };
    expect(() => validateConfig(config)).toThrow(reason);
    expect(() => decideStart(verdict("normal"), "index_build", config)).toThrow(
      reason,
    );
    expect(() => decideWhileRunning([], config)).toThrow(reason);
    expect(() => isHeldTooLong({ heldSince: 0 }, 1000, config)).toThrow(reason);
    expect(() =>
      nextBatch({
        state: state(),
        verdict: verdict("normal"),
        lastDurationMs: null,
        clock,
        config,
      }),
    ).toThrow(reason);
  }
});

test("valid busy-window time zones authorize work and support held-budget decisions", () => {
  for (const timeZone of [
    "UTC",
    "Europe/Prague",
    "America/New_York",
    "Asia/Kolkata",
  ]) {
    const config = {
      ...defaultConfig,
      busyWindows: [{ start: "00:00", end: "01:00", timeZone }],
      maxHeldMs: 1000,
    };
    const decision = decideStart(verdict("normal"), "index_build", config);
    expect(decision.decision).toBe("start");
    expectLogged(decision);
    expect(
      isHeldTooLong(
        { heldSince: Date.parse("2026-01-01T12:00:00Z") },
        Date.parse("2026-01-01T12:00:01Z"),
        config,
      ),
    ).toBe(true);
  }
});

test("explicitly unconfigured signals are logged and neutral for all other health kinds", () => {
  const disabled = reading(null, "not_configured");
  const onlyDisabled = combine([disabled]);
  expect(onlyDisabled.kind).toBe("normal");
  const start = decideStart(onlyDisabled, "index_build", defaultConfig);
  expect(start.decision).toBe("start");
  expect(start.verdict.signals).toEqual([disabled]);
  expectLogged(start);
  for (const kind of kinds) {
    const healthyOrBlocking = reading(valueByKind[kind], kind);
    const combined = combine([disabled, healthyOrBlocking]);
    expect(combined.kind).toBe(kind);
    expect(combine([healthyOrBlocking, disabled]).kind).toBe(kind);
    expectLogged(decideStart(combined, "index_build", defaultConfig));
    expect(combined.signals).toEqual([disabled, healthyOrBlocking]);
  }
  expect(decideWhileRunning([disabled, disabled], defaultConfig).decision).toBe(
    "continue",
  );
});
