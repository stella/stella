import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  runAsCorpusSearchCaller,
  runWithPatientCorpusReads,
} from "@/api/lib/legal-search/corpus-index-admission";
import {
  getPublicReadSignal,
  runWithPublicReadScope,
  withPublicReadIo,
} from "@/api/lib/legal-search/public-read-timeout-context";
import { createPublicSearchCoalescer } from "@/api/lib/legal-search/public-search-coalescer";
import {
  findRequestBudgetExpiry,
  remainingRequestBudgetMs,
  requestBudgetExpiry,
  requestStartedAtMs,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";
import {
  getTenantActionSizePolicy,
  withTenantActionSizePolicy,
} from "@/api/lib/rate-limit/action-size-limits";
import { createManualTiming } from "@/api/tests/helpers/fake-public-read-slots";

type Answer = { value: number; complete: boolean };

const createCoalescer = (
  overrides: { now?: () => number; ttlMs?: number; maxEntries?: number } = {},
) =>
  createPublicSearchCoalescer<Answer>({
    limits: {
      maxEntries: overrides.maxEntries ?? 16,
      maxBytes: 1024 * 1024,
      ttlMs: overrides.ttlMs ?? 1000,
    },
    now: overrides.now ?? (() => 0),
  });

const cacheable = (answer: Answer) => answer.complete;

const deferred = <T>() => Promise.withResolvers<T>();

describe("public search coalescer", () => {
  test("N identical concurrent searches run once and all get the answer", async () => {
    const coalescer = createCoalescer();
    const gate = deferred<Answer>();
    let runs = 0;
    const searches = Array.from({ length: 20 }, async () =>
      coalescer.search({
        key: "same",
        cacheable,
        run: async () => {
          runs += 1;
          return await gate.promise;
        },
      }),
    );
    gate.resolve({ value: 7, complete: true });
    const answers = await Promise.all(searches);
    expect(runs).toBe(1);
    expect(answers.map(({ value }) => value)).toEqual(
      Array.from({ length: 20 }, () => 7),
    );
  });

  test("distinct keys each run their own read", async () => {
    const coalescer = createCoalescer();
    let runs = 0;
    await Promise.all(
      Array.from({ length: 5 }, async (_, index) =>
        coalescer.search({
          key: String(index),
          cacheable,
          run: async () => {
            runs += 1;
            return { value: index, complete: true };
          },
        }),
      ),
    );
    expect(runs).toBe(5);
  });

  test("a complete answer is served within the TTL and refetched after it", async () => {
    let clock = 0;
    const coalescer = createCoalescer({ now: () => clock, ttlMs: 100 });
    let runs = 0;
    const search = async () =>
      await coalescer.search({
        key: "k",
        cacheable,
        run: async () => {
          runs += 1;
          return { value: runs, complete: true };
        },
      });
    expect((await search()).value).toBe(1);
    clock = 50;
    expect((await search()).value).toBe(1);
    expect(runs).toBe(1);
    clock = 101;
    expect((await search()).value).toBe(2);
  });

  test("an incomplete answer is shared with waiters but never kept", async () => {
    const coalescer = createCoalescer();
    const gate = deferred<Answer>();
    let runs = 0;
    const run = async () => {
      runs += 1;
      return await gate.promise;
    };
    const first = coalescer.search({ key: "k", cacheable, run });
    const second = coalescer.search({ key: "k", cacheable, run });
    gate.resolve({ value: 1, complete: false });
    await Promise.all([first, second]);
    expect(runs).toBe(1);
    await coalescer.search({
      key: "k",
      cacheable,
      run: async () => {
        runs += 1;
        return { value: 2, complete: false };
      },
    });
    expect(runs).toBe(2);
  });

  test("a kept answer is private: mutating one caller's copy changes nothing", async () => {
    const coalescer = createCoalescer();
    const run = async () => ({ value: 1, complete: true });
    const first = await coalescer.search({ key: "k", cacheable, run });
    first.value = 99;
    const second = await coalescer.search({ key: "k", cacheable, run });
    expect(second.value).toBe(1);
  });

  test("a failed read rejects every waiter and is not kept", async () => {
    const coalescer = createCoalescer();
    const gate = deferred<Answer>();
    const run = async () => await gate.promise;
    const first = coalescer.search({ key: "k", cacheable, run });
    const second = coalescer.search({ key: "k", cacheable, run });
    gate.reject(new Error("engine down"));
    expect(await rejectionOf(first)).toMatchObject({ message: "engine down" });
    expect(await rejectionOf(second)).toMatchObject({ message: "engine down" });
    const retried = await coalescer.search({
      key: "k",
      cacheable,
      run: async () => ({ value: 3, complete: true }),
    });
    expect(retried.value).toBe(3);
  });

  test("one caller leaving does not cancel the read for the others", async () => {
    const coalescer = createCoalescer();
    const gate = deferred<Answer>();
    let readAborted = false;
    const left = new AbortController();
    const run = async (signal: AbortSignal) => {
      signal.addEventListener("abort", () => {
        readAborted = true;
      });
      return await gate.promise;
    };
    const leaving = coalescer.search({
      key: "k",
      signal: left.signal,
      cacheable,
      run,
    });
    const staying = coalescer.search({ key: "k", cacheable, run });
    left.abort(new Error("caller left"));
    expect(await rejectionOf(leaving)).toMatchObject({
      message: "caller left",
    });
    expect(readAborted).toBe(false);
    gate.resolve({ value: 5, complete: true });
    expect((await staying).value).toBe(5);
  });

  test("the read is cancelled once every caller has left", async () => {
    const coalescer = createCoalescer();
    const gate = deferred<Answer>();
    let abortReason: unknown;
    const first = new AbortController();
    const second = new AbortController();
    const run = async (signal: AbortSignal) => {
      signal.addEventListener("abort", () => {
        abortReason = signal.reason;
        gate.reject(signal.reason);
      });
      return await gate.promise;
    };
    const one = coalescer.search({
      key: "k",
      signal: first.signal,
      cacheable,
      run,
    });
    const two = coalescer.search({
      key: "k",
      signal: second.signal,
      cacheable,
      run,
    });
    first.abort(new Error("first left"));
    expect(await rejectionOf(one)).toMatchObject({ message: "first left" });
    expect(abortReason).toBeUndefined();
    second.abort(new Error("second left"));
    expect(await rejectionOf(two)).toMatchObject({ message: "second left" });
    expect(abortReason).toBeDefined();
  });

  test("a caller already cancelled joins nothing", async () => {
    const coalescer = createCoalescer();
    const left = new AbortController();
    left.abort(new Error("gone"));
    let runs = 0;
    expect(
      await rejectionOf(
        coalescer.search({
          key: "k",
          signal: left.signal,
          cacheable,
          run: async () => {
            runs += 1;
            return { value: 1, complete: true };
          },
        }),
      ),
    ).toMatchObject({ message: "gone" });
    expect(runs).toBe(0);
  });

  test("the entry bound evicts the least recently used answer", async () => {
    const coalescer = createCoalescer({ maxEntries: 2 });
    let runs = 0;
    const search = async (key: string) =>
      await coalescer.search({
        key,
        cacheable,
        run: async () => {
          runs += 1;
          return { value: runs, complete: true };
        },
      });
    await search("a");
    await search("b");
    await search("a");
    await search("c");
    expect(runs).toBe(3);
    // "a" was refreshed before "c" arrived, so "b" is the one evicted.
    await search("a");
    expect(runs).toBe(3);
    await search("b");
    expect(runs).toBe(4);
  });
});

/** What a caller's public-read scope answered, once it has. */
type Waiting = {
  outcome: Result<Answer, unknown> | undefined;
  answered: Promise<Result<Answer, unknown> | undefined>;
};

/** One caller in a public-read scope of its own, as the MCP tools run it. */
const searchAsCaller = (
  search: () => Promise<Answer>,
  signal: AbortSignal,
): Waiting => {
  const waiting: Waiting = {
    outcome: undefined,
    answered: Promise.resolve(undefined),
  };
  waiting.answered = runWithPublicReadScope(
    { budgetMs: 1000, signal },
    search,
  ).then((outcome) => {
    waiting.outcome = outcome;
    return outcome;
  });
  return waiting;
};

/** Every reaction queued so far, and the ones they queue. */
const turn = async () => {
  for (let round = 0; round < 4; round += 1) {
    const next = Promise.withResolvers<undefined>();
    setImmediate(() => {
      next.resolve(undefined);
    });
    await next.promise;
  }
};

describe("a shared search runs as its own", () => {
  test("the caller that started it leaving holds no slot and cancels nothing another waits on", async () => {
    const coalescer = createCoalescer();
    const gate = deferred<Answer>();
    let readSignal: AbortSignal | undefined;
    const run = async () =>
      await withPublicReadIo("corpus-index", async (io) => {
        readSignal = io.signal;
        return await gate.promise;
      });
    const starter = new AbortController();
    const follower = new AbortController();
    const search = async () =>
      await coalescer.search({ key: "k", cacheable, run });
    const started = searchAsCaller(search, starter.signal);
    const following = searchAsCaller(search, follower.signal);
    await turn();
    starter.abort(new Error("starter left"));
    await turn();
    // Answered at once: its scope does not wait on the shared read.
    expect(started.outcome).toEqual(Result.err(new Error("starter left")));
    expect(readSignal?.aborted).toBe(false);
    gate.resolve({ value: 4, complete: false });
    await turn();
    expect(following.outcome).toEqual(Result.ok({ value: 4, complete: false }));
  });

  test("a caller leaves by its own scope's cancellation, without passing a signal", async () => {
    const coalescer = createCoalescer();
    const gate = deferred<Answer>();
    let flightSignal: AbortSignal | undefined;
    const run = async (signal: AbortSignal) => {
      flightSignal = signal;
      return await gate.promise;
    };
    const search = async () =>
      await coalescer.search({ key: "k", cacheable, run });
    const first = new AbortController();
    const second = new AbortController();
    const one = searchAsCaller(search, first.signal);
    const two = searchAsCaller(search, second.signal);
    await turn();
    second.abort(new Error("second left"));
    await turn();
    expect(two.outcome).toEqual(Result.err(new Error("second left")));
    expect(flightSignal?.aborted).toBe(false);
    first.abort(new Error("first left"));
    await turn();
    expect(one.outcome).toEqual(Result.err(new Error("first left")));
    // Nobody is left to answer.
    expect(flightSignal?.aborted).toBe(true);
  });

  test("a caller with less time leaves the shared search at its own deadline", async () => {
    const clock = createManualTiming();
    const performanceNow = spyOn(performance, "now").mockImplementation(() =>
      clock.timing.now(),
    );
    try {
      const coalescer = createPublicSearchCoalescer<Answer>({
        limits: { maxEntries: 16, maxBytes: 1024 * 1024, ttlMs: 1000 },
        now: () => 0,
        schedule: clock.timing.schedule,
      });
      const gate = deferred<Answer>();
      const search = async () =>
        await coalescer.search({
          key: "k",
          cacheable,
          run: async () => await gate.promise,
        });
      const long = runWithinRequestLatencyBudget(
        { label: "search_case_law", budgetMs: 20_000 },
        () => searchAsCaller(search, new AbortController().signal),
      );
      await clock.advance(19_000);
      const short = runWithinRequestLatencyBudget(
        { label: "search_case_law", budgetMs: 500 },
        () => searchAsCaller(search, new AbortController().signal),
      );
      await clock.advance(499);
      expect(short.outcome).toBeUndefined();
      await clock.advance(1);
      const left = short.outcome;
      expect(
        left !== undefined && Result.isError(left)
          ? findRequestBudgetExpiry(left.error)
          : undefined,
      ).toBeDefined();
      expect(long.outcome).toBeUndefined();
      gate.resolve({ value: 2, complete: false });
      await clock.settle();
      expect(long.outcome).toEqual(Result.ok({ value: 2, complete: false }));
    } finally {
      performanceNow.mockRestore();
    }
  });
});

describe("a shared search belongs to no caller's request", () => {
  /** A clock for budgets, deadlines and the coalescer's timers alike. */
  const manualClock = () => {
    const clock = createManualTiming();
    const performanceNow = spyOn(performance, "now").mockImplementation(() =>
      clock.timing.now(),
    );
    const coalescer = createPublicSearchCoalescer<Answer>({
      limits: { maxEntries: 16, maxBytes: 1024 * 1024, ttlMs: 1000 },
      now: () => 0,
      schedule: clock.timing.schedule,
    });
    return {
      clock,
      coalescer,
      [Symbol.dispose]: () => performanceNow.mockRestore(),
    };
  };

  test("its run reads none of its starter's request context", async () => {
    using timed = manualClock();
    const seen = deferred<unknown>();
    const policy = withTenantActionSizePolicy(
      { pageSize: 5, requestBytes: 1024, responseBytes: 1024 },
      () =>
        runAsCorpusSearchCaller("starter", () =>
          runWithPatientCorpusReads(() =>
            runWithinRequestLatencyBudget(
              { label: "search_case_law", budgetMs: 1000 },
              () =>
                searchAsCaller(
                  async () =>
                    await timed.coalescer.search({
                      key: "k",
                      cacheable,
                      run: async () => {
                        seen.resolve({
                          tenantPolicy: getTenantActionSizePolicy(),
                          remainingMs: remainingRequestBudgetMs(),
                        });
                        return await Promise.resolve({
                          value: 1,
                          complete: false,
                        });
                      },
                    }),
                  new AbortController().signal,
                ),
            ),
          ),
        ),
    );
    await policy.answered;
    expect(await seen.promise).toEqual({
      tenantPolicy: undefined,
      remainingMs: 1000,
    });
  });

  test("its budget grows to its latest caller's and keeps it when the starter leaves", async () => {
    using timed = manualClock();
    const gate = deferred<undefined>();
    const budgets: (number | undefined)[] = [];
    const search = async () =>
      await timed.coalescer.search({
        key: "k",
        cacheable,
        run: async () => {
          await gate.promise;
          budgets.push(remainingRequestBudgetMs(), requestStartedAtMs());
          return { value: 3, complete: false };
        },
      });
    const starterLeaves = new AbortController();
    const starter = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 1000 },
      () => searchAsCaller(search, starterLeaves.signal),
    );
    await timed.clock.advance(500);
    const follower = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 1000 },
      () => searchAsCaller(search, new AbortController().signal),
    );
    await timed.clock.settle();
    starterLeaves.abort(new Error("starter left"));
    await timed.clock.advance(400);
    gate.resolve(undefined);
    await timed.clock.settle();
    // The follower's deadline at 1500, counted from the starter's start.
    expect(budgets).toEqual([600, 0]);
    expect(starter.outcome).toEqual(Result.err(new Error("starter left")));
    expect(follower.outcome).toEqual(Result.ok({ value: 3, complete: false }));
  });

  test("a caller its flight's budget failed before its own deadline asks again", async () => {
    using timed = manualClock();
    const runs: string[] = [];
    const firstRead = deferred<undefined>();
    const search = async () =>
      await timed.coalescer.search({
        key: "k",
        cacheable,
        run: async () => {
          runs.push("run");
          if (runs.length > 1) {
            return { value: 4, complete: false };
          }
          // A read bounded when only the starter's time was counted in.
          await firstRead.promise;
          return await Promise.reject(
            requestBudgetExpiry(new Error("engine read timed out"), {
              clampedTimeout: true,
            }) ?? panic("The flight runs in a budget"),
          );
        },
      });
    const starter = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 1000 },
      () => searchAsCaller(search, new AbortController().signal),
    );
    await timed.clock.advance(500);
    const follower = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 1000 },
      () => searchAsCaller(search, new AbortController().signal),
    );
    await timed.clock.advance(500);
    firstRead.resolve(undefined);
    await timed.clock.settle();
    expect(
      starter.outcome !== undefined && Result.isError(starter.outcome)
        ? findRequestBudgetExpiry(starter.outcome.error)
        : undefined,
    ).toBeDefined();
    expect(follower.outcome).toEqual(Result.ok({ value: 4, complete: false }));
    expect(runs).toEqual(["run", "run"]);
  });
});

describe("a caller out of time is never answered", () => {
  /** A clock the test sets, and deadline timers that never fire on their own. */
  const frozenDeadlines = () => {
    const clock = { nowMs: 0 };
    const performanceNow = spyOn(performance, "now").mockImplementation(
      () => clock.nowMs,
    );
    const coalescer = createPublicSearchCoalescer<Answer>({
      limits: { maxEntries: 16, maxBytes: 1024 * 1024, ttlMs: 1000 },
      now: () => 0,
      schedule: () => () => undefined,
    });
    return {
      clock,
      coalescer,
      [Symbol.dispose]: () => performanceNow.mockRestore(),
    };
  };

  const isDeadline = (outcome: Result<Answer, unknown> | undefined) =>
    outcome !== undefined &&
    Result.isError(outcome) &&
    findRequestBudgetExpiry(outcome.error) !== undefined;

  test("by a kept answer", async () => {
    using frozen = frozenDeadlines();
    const search = async () =>
      await frozen.coalescer.search({
        key: "k",
        cacheable,
        run: async () => await Promise.resolve({ value: 1, complete: true }),
      });
    expect(await search()).toEqual({ value: 1, complete: true });
    const late = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 500, startedAtMs: -500 },
      () => searchAsCaller(search, new AbortController().signal),
    );
    await late.answered;
    expect(isDeadline(late.outcome)).toBe(true);
  });

  test("by a shared search it joins", async () => {
    using frozen = frozenDeadlines();
    const gate = deferred<Answer>();
    const search = async () =>
      await frozen.coalescer.search({
        key: "k",
        cacheable,
        run: async () => await gate.promise,
      });
    const first = searchAsCaller(search, new AbortController().signal);
    const late = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 500, startedAtMs: -500 },
      () => searchAsCaller(search, new AbortController().signal),
    );
    gate.resolve({ value: 2, complete: false });
    await Promise.all([first.answered, late.answered]);
    expect(first.outcome).toEqual(Result.ok({ value: 2, complete: false }));
    expect(isDeadline(late.outcome)).toBe(true);
  });

  test("by a shared search that answers after its deadline, before its timer", async () => {
    using frozen = frozenDeadlines();
    const gate = deferred<Answer>();
    const search = async () =>
      await frozen.coalescer.search({
        key: "k",
        cacheable,
        run: async () => await gate.promise,
      });
    const caller = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 500 },
      () => searchAsCaller(search, new AbortController().signal),
    );
    await turn();
    frozen.clock.nowMs = 500;
    gate.resolve({ value: 3, complete: false });
    await caller.answered;
    expect(isDeadline(caller.outcome)).toBe(true);
  });
});

const WAITERS = 4;
const TICK_MS = 10;

const flightStepArbitrary = fc.oneof(
  fc.record({
    type: fc.constantFrom("join", "abort"),
    waiter: fc.integer({ min: 0, max: WAITERS - 1 }),
  }),
  fc.constant({ type: "tick" } as const),
);

type FlightStep =
  typeof flightStepArbitrary extends fc.Arbitrary<infer S> ? S : never;

type ModelWaiter =
  | { state: "idle" }
  | {
      state: "waiting";
      flight: number;
      leavesAtMs: number;
      waiting: Waiting;
      controller: AbortController;
    }
  | {
      state: "left";
      flight: number;
      reason: "aborted" | "deadline";
      waiting: Waiting;
    };

type StartedFlight = {
  signal: AbortSignal;
  scopeSignal: AbortSignal | undefined;
  answer: PromiseWithResolvers<Answer>;
};

const checkFlightOrder = async (
  steps: readonly FlightStep[],
  deadlines: readonly (number | undefined)[],
) => {
  const clock = createManualTiming();
  const performanceNow = spyOn(performance, "now").mockImplementation(() =>
    clock.timing.now(),
  );
  try {
    const coalescer = createPublicSearchCoalescer<Answer>({
      limits: { maxEntries: 16, maxBytes: 1024 * 1024, ttlMs: 1000 },
      now: () => 0,
      schedule: clock.timing.schedule,
    });
    const started: StartedFlight[] = [];
    const run = async (signal: AbortSignal) => {
      const flight: StartedFlight = {
        signal,
        scopeSignal: getPublicReadSignal(),
        answer: deferred<Answer>(),
      };
      started.push(flight);
      signal.addEventListener(
        "abort",
        () => {
          flight.answer.reject(signal.reason);
        },
        { once: true },
      );
      return await withPublicReadIo(
        "corpus-index",
        async () => await flight.answer.promise,
      );
    };
    const waiters: ModelWaiter[] = Array.from({ length: WAITERS }, () => ({
      state: "idle",
    }));
    const membersOf = (flight: number) =>
      waiters.filter(
        (waiter) => waiter.state !== "idle" && waiter.flight === flight,
      );
    const isLive = (flight: number) =>
      membersOf(flight).some(({ state }) => state === "waiting");
    let flights = 0;

    const join = (index: number) => {
      const controller = new AbortController();
      const search = () =>
        searchAsCaller(
          async () =>
            await coalescer.search({
              key: "k",
              cacheable: () => false,
              run,
            }),
          controller.signal,
        );
      const deadlineTicks = deadlines[index];
      const waiting =
        deadlineTicks === undefined
          ? search()
          : runWithinRequestLatencyBudget(
              {
                label: "search_case_law",
                budgetMs: deadlineTicks * TICK_MS,
              },
              search,
            );
      // A flight whose callers all left is gone: the next caller starts one.
      const flight =
        flights > 0 && isLive(flights - 1) ? flights - 1 : flights++;
      waiters[index] = {
        state: "waiting",
        flight,
        leavesAtMs:
          deadlineTicks === undefined
            ? Number.POSITIVE_INFINITY
            : clock.timing.now() + deadlineTicks * TICK_MS,
        waiting,
        controller,
      };
    };

    const settleModel = () => {
      for (const [index, waiter] of waiters.entries()) {
        if (waiter.state !== "waiting") {
          continue;
        }
        const aborted = waiter.controller.signal.aborted;
        if (aborted || clock.timing.now() >= waiter.leavesAtMs) {
          waiters[index] = {
            state: "left",
            flight: waiter.flight,
            reason: aborted ? "aborted" : "deadline",
            waiting: waiter.waiting,
          };
        }
      }
    };

    const checkInvariants = () => {
      expect(started).toHaveLength(flights);
      for (const [index, flight] of started.entries()) {
        // Cancelled once, and only once, every caller of it has left.
        expect(flight.signal.aborted).toBe(!isLive(index));
        // Its reads see its own cancellation, never a caller's.
        expect(flight.scopeSignal).toBeDefined();
        expect(flight.scopeSignal?.aborted).toBe(flight.signal.aborted);
      }
      for (const waiter of waiters) {
        switch (waiter.state) {
          case "idle":
            break;
          case "waiting":
            expect(waiter.waiting.outcome).toBeUndefined();
            break;
          case "left": {
            // Answered when it left, with its own reason.
            const { outcome } = waiter.waiting;
            expect(outcome !== undefined && Result.isError(outcome)).toBe(true);
            if (outcome !== undefined && Result.isError(outcome)) {
              expect(findRequestBudgetExpiry(outcome.error) !== undefined).toBe(
                waiter.reason === "deadline",
              );
            }
            break;
          }
          default:
            waiter satisfies never;
        }
      }
    };

    for (const step of steps) {
      switch (step.type) {
        case "join":
          if (waiters[step.waiter]?.state === "idle") {
            join(step.waiter);
          }
          break;
        case "abort": {
          const waiter = waiters[step.waiter];
          if (waiter?.state === "waiting") {
            waiter.controller.abort(new Error(`caller ${step.waiter} left`));
          }
          break;
        }
        case "tick":
          await clock.advance(TICK_MS);
          break;
        default:
          step satisfies never;
      }
      await clock.settle();
      await turn();
      settleModel();
      checkInvariants();
    }

    const answer = { value: 1, complete: false };
    for (const [index, flight] of started.entries()) {
      if (isLive(index)) {
        flight.answer.resolve(answer);
      }
    }
    await clock.settle();
    await turn();
    for (const waiter of waiters) {
      if (waiter.state === "waiting") {
        expect(waiter.waiting.outcome).toEqual(Result.ok(answer));
      }
    }
  } finally {
    performanceNow.mockRestore();
  }
};

test("a shared search holds for every order of joins, departures and deadlines", async () => {
  await assertProperty(
    "public search flight: join, leave and deadline orders",
    fc.asyncProperty(
      fc.array(flightStepArbitrary, { maxLength: 24 }),
      fc.array(fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }), {
        minLength: WAITERS,
        maxLength: WAITERS,
      }),
      checkFlightOrder,
    ),
    { numRuns: 150 },
  );
});
