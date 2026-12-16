import { panic, UnhandledException } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { readFailureBrand } from "@stll/errors";
import { withFakeTimers } from "@stll/test-kit";

import { HandlerError, TimeoutError } from "@/api/lib/errors/tagged-errors";
import {
  findRequestBudgetExpiry,
  remainingAnswerTimeMs,
  remainingRequestBudgetMs,
  requestBoundedTimeout,
  requestBoundedTimeoutMs,
  requestBudgetExpiry,
  requestStartedAtMs,
  runBeforeAnswerDeadline,
  runBeforeRequestDeadline,
  runBoundedRequestStep,
  runWithAnswerDeadline,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";

/** A step that never settles: only a budget ends the wait. */
const never = async <T>(): Promise<T> =>
  await Promise.withResolvers<T>().promise;

describe("request latency budget", () => {
  test("leaves a timeout alone outside a request scope", () => {
    expect(remainingRequestBudgetMs()).toBeUndefined();
    expect(requestBoundedTimeoutMs(30_000)).toBe(30_000);
    expect(requestBoundedTimeoutMs(0)).toBe(0);
  });

  test("clamps a longer timeout to what is left of the request", () => {
    runWithinRequestLatencyBudget(
      { label: "search_legislation", budgetMs: 8000 },
      () => {
        const bounded = requestBoundedTimeoutMs(30_000);
        expect(bounded).toBeLessThanOrEqual(8000);
        expect(bounded).toBeGreaterThan(7000);
        expect(requestBoundedTimeoutMs(1500)).toBe(1500);
      },
    );
  });

  test("bounds a timeout of its own that has none", () => {
    runWithinRequestLatencyBudget(
      { label: "read_statute", budgetMs: 2000 },
      () => {
        expect(requestBoundedTimeoutMs(0)).toBeLessThanOrEqual(2000);
        expect(requestBoundedTimeoutMs(0)).toBeGreaterThan(0);
      },
    );
  });

  test("never reads a spent budget as no deadline", () => {
    // A zero budget is spent the moment the scope opens.
    runWithinRequestLatencyBudget(
      { label: "read_statute", budgetMs: 0 },
      () => {
        expect(remainingRequestBudgetMs()).toBe(0);
        expect(requestBoundedTimeoutMs(30_000)).toBe(1);
        expect(requestBoundedTimeoutMs(0)).toBe(1);
      },
    );
  });

  test("carries the scope through awaited work", async () => {
    await runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 8000 },
      async () => {
        await Promise.resolve();
        const nested = await Promise.resolve().then(() =>
          requestBoundedTimeoutMs(30_000),
        );
        expect(nested).toBeLessThanOrEqual(8000);
      },
    );
  });
});

describe("request budget expiry", () => {
  const cause = new Error("statement cancelled");

  test("names nothing outside a scope, or for another failure while budget remains", () => {
    expect(
      requestBudgetExpiry(cause, { clampedTimeout: true }),
    ).toBeUndefined();
    runWithinRequestLatencyBudget(
      { label: "read_statute", budgetMs: 2000 },
      () => {
        expect(
          requestBudgetExpiry(cause, { clampedTimeout: false }),
        ).toBeUndefined();
      },
    );
  });

  test("names a clamped timeout that surfaces just before the deadline", () => {
    // The clamp floors to whole milliseconds, so the dependency can give up
    // while a fraction of the budget is left: provenance, not the clock,
    // makes it the budget's.
    runWithinRequestLatencyBudget(
      { label: "read_statute", budgetMs: 2000 },
      () => {
        expect(remainingRequestBudgetMs()).toBeGreaterThan(0);
        const expiry = requestBudgetExpiry(cause, { clampedTimeout: true });
        expect(expiry).toBeInstanceOf(TimeoutError);
        expect(readFailureBrand(expiry)).toEqual({
          reason: "timeout_budgeted",
          source: "instance",
        });
      },
    );
  });

  test("keeps a failure the caller does not attribute to the budget, even past the deadline", () => {
    runWithinRequestLatencyBudget(
      { label: "read_statute", budgetMs: 0 },
      () => {
        expect(
          requestBudgetExpiry(cause, { clampedTimeout: false }),
        ).toBeUndefined();
      },
    );
  });

  test("reports a clamped timeout as the budget's, cause kept", () => {
    const ended = new Error("connection ended by the server");
    runWithinRequestLatencyBudget(
      { label: "read_statute", budgetMs: 0 },
      () => {
        const expiry = requestBudgetExpiry(ended, { clampedTimeout: true });
        expect(expiry).toBeInstanceOf(TimeoutError);
        expect(expiry).toMatchObject({
          label: "read_statute",
          timeoutMs: 0, // timeout under test
          cause: ended,
        });
        expect(readFailureBrand(expiry)).toEqual({
          reason: "timeout_budgeted",
          source: "instance",
        });
      },
    );
  });

  test("counts the budget from the request's start, not from the scope", () => {
    const clock = spyOn(performance, "now").mockReturnValue(1500);
    try {
      runWithinRequestLatencyBudget(
        {
          label: "read_statute",
          budgetMs: 2000,
          startedAtMs: 0,
        },
        () => {
          expect(requestBoundedTimeoutMs(30_000)).toBe(500);
          clock.mockReturnValue(1999);
          expect(requestBoundedTimeoutMs(30_000)).toBe(1);
          clock.mockReturnValue(2000);
          expect(remainingRequestBudgetMs()).toBe(0);
          expect(requestBoundedTimeoutMs(30_000)).toBe(1);
        },
      );
    } finally {
      clock.mockRestore();
    }
  });

  test("attributes a timeout to the request only when it keeps the request's deadline", () => {
    expect(requestBoundedTimeout(30_000).endsAtRequestDeadline).toBe(false);
    runWithinRequestLatencyBudget(
      { label: "search_legislation", budgetMs: 8000 },
      () => {
        expect(requestBoundedTimeout(30_000).endsAtRequestDeadline).toBe(true);
        expect(requestBoundedTimeout(0).endsAtRequestDeadline).toBe(true);
        expect(requestBoundedTimeout(1500)).toEqual({
          timeoutMs: 1500, // timeout under test
          endsAtRequestDeadline: false,
        });
        // A timeout passed down as what is left of the request keeps its
        // deadline even though the clamp floors to whole milliseconds.
        const remaining = remainingRequestBudgetMs() ?? panic("in scope");
        expect(
          requestBoundedTimeout(remaining - 0.5).endsAtRequestDeadline,
        ).toBe(true);
      },
    );
  });

  test("finds the budget's expiry through the errors that carry it, and only it", () => {
    runWithinRequestLatencyBudget(
      { label: "search_legislation", budgetMs: 0 },
      () => {
        const expiry =
          requestBudgetExpiry(cause, { clampedTimeout: true }) ??
          panic("in scope");
        const carried = new HandlerError({
          status: 503,
          code: "search_index_unavailable",
          message: "refused",
          cause: new UnhandledException({ cause: expiry }),
        });
        expect(findRequestBudgetExpiry(carried)).toBe(expiry);
        expect(
          findRequestBudgetExpiry(
            new TimeoutError({
              message: "a timeout of its own",
              label: "search_legislation",
              timeoutMs: 20, // timeout under test
            }),
          ),
        ).toBeUndefined();
        expect(findRequestBudgetExpiry(cause)).toBeUndefined();
      },
    );
  });
});

describe("answer deadline", () => {
  const cause = new Error("statement cancelled");

  /** What the scope `runBeforeAnswerDeadline` opens holds, read at `now`. */
  const answerScopeAt = (now: number) => {
    const clock = spyOn(performance, "now").mockReturnValue(now);
    try {
      return runBeforeAnswerDeadline(() => ({
        startedAtMs: requestStartedAtMs(),
        budgetMs: requestBudgetExpiry(cause, { clampedTimeout: true })
          ?.timeoutMs,
        remainingMs: remainingRequestBudgetMs(),
        answerMs: remainingAnswerTimeMs(),
      }));
    } finally {
      clock.mockRestore();
    }
  };

  test("cuts the budget at the answer deadline", () => {
    runWithinRequestLatencyBudget(
      {
        label: "search_case_law.continuation",
        budgetMs: 60_000,
        startedAtMs: 1000,
        answerAtMs: 6400,
      },
      () => {
        expect(answerScopeAt(2000)).toEqual({
          startedAtMs: 1000,
          budgetMs: 5400,
          remainingMs: 4400,
          answerMs: 4400,
        });
      },
    );
  });

  test.each([
    { startedWorkAtMs: 0, answerMs: 18_000 },
    // Admitted halfway: the answer is still wanted at 18 s, not at 19 s.
    { startedWorkAtMs: 10_000, answerMs: 8000 },
    { startedWorkAtMs: 19_000, answerMs: 0 },
  ])(
    "wants the answer at a share of the call, work started at $startedWorkAtMs ms",
    ({ startedWorkAtMs, answerMs }) => {
      runWithinRequestLatencyBudget(
        { label: "search_legislation", budgetMs: 20_000, startedAtMs: 0 },
        () => {
          const clock = spyOn(performance, "now").mockReturnValue(
            startedWorkAtMs,
          );
          try {
            expect(
              runWithAnswerDeadline(0.9, () => ({
                answerMs: remainingAnswerTimeMs(),
                remainingMs: remainingRequestBudgetMs(),
              })),
            ).toEqual({ answerMs, remainingMs: 20_000 - startedWorkAtMs });
          } finally {
            clock.mockRestore();
          }
        },
      );
    },
  );

  test("an answer due before the work began is due at its start, never a negative budget", () => {
    // A run that starts after the call that asked for it already answered.
    runWithinRequestLatencyBudget(
      {
        label: "search_case_law.continuation",
        budgetMs: 60_000,
        startedAtMs: 1000,
        answerAtMs: 500,
      },
      () => {
        expect(answerScopeAt(1200)).toEqual({
          startedAtMs: 1000,
          budgetMs: 0,
          remainingMs: 0,
          answerMs: 0,
        });
        // A reserve that moves the answer before the start does the same.
        runBeforeRequestDeadline(
          { label: "search_case_law.phrasing", reserveMs: 1000 },
          () => {
            const scope = answerScopeAt(1200);
            expect(scope.startedAtMs).toBe(1000);
            expect(scope.budgetMs).toBe(0);
          },
        );
      },
    );
  });
});

describe("bounded request step", () => {
  test("answers the step's value when it completes in time", async () => {
    expect(
      await runBoundedRequestStep(async () => await Promise.resolve(42), {
        label: "case-law-admitted-courts",
        budgetMs: 1000,
      }),
    ).toEqual({ status: "complete", value: 42 });
  });

  test("degrades at its sub-budget instead of waiting", async () => {
    await withFakeTimers(async (timers) => {
      const started = Promise.withResolvers<AbortSignal>();
      const pending = runBoundedRequestStep(
        async (signal) => {
          started.resolve(signal);
          return await never();
        },
        { label: "case-law-admitted-courts", budgetMs: 20 },
      );
      const signal = await started.promise;
      await timers.advance(19);
      expect(signal.aborted).toBe(false);
      await timers.advance(1);
      expect(signal.aborted).toBe(true);
      const step = await pending;
      expect(step).toMatchObject({
        status: "degraded",
        reason: "budget_exhausted",
        budgetMs: 20,
      });
      expect(step.status === "degraded" ? step.error : undefined).toBe(
        signal.reason,
      );
      expect(
        step.status === "degraded" ? readFailureBrand(step.error) : undefined,
      ).toEqual({ reason: "timeout_budgeted", source: "instance" });
      expect(timers.pendingTimers()).toBe(0);
    });
  });

  test("degrades at the request's budget when that is the shorter", async () => {
    await withFakeTimers(async (timers) => {
      const clock = spyOn(performance, "now").mockImplementation(
        timers.clock.monotonic,
      );
      try {
        const started = Promise.withResolvers<AbortSignal>();
        const pending = runWithinRequestLatencyBudget(
          { label: "search_case_law", budgetMs: 20 },
          async () =>
            await runBoundedRequestStep(
              async (signal) => {
                started.resolve(signal);
                return await never();
              },
              { label: "case-law-admitted-courts", budgetMs: 60_000 },
            ),
        );
        const signal = await started.promise;
        await timers.advance(19);
        expect(signal.aborted).toBe(false);
        await timers.advance(1);
        expect(signal.aborted).toBe(true);
        expect(await pending).toMatchObject({
          status: "degraded",
          reason: "budget_exhausted",
          budgetMs: 20,
          error: signal.reason,
        });
        expect(timers.pendingTimers()).toBe(0);
      } finally {
        clock.mockRestore();
      }
    });
  });

  test("reports any other failure as failed, with its own error", async () => {
    const failure = new Error("court list unreadable");
    expect(
      await runBoundedRequestStep(async () => await Promise.reject(failure), {
        label: "case-law-admitted-courts",
        budgetMs: 1000,
      }),
    ).toEqual({ status: "failed", error: failure });
  });
});
