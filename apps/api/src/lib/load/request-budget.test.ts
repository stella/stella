import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { ModelDeadlineExceededError } from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createRequestBudget,
  RequestOutOfTimeError,
} from "@/api/lib/load/request-budget";
import {
  callerTimeoutFor,
  EDGE_RESPONSE_LIMIT_MS,
} from "@/api/lib/load/request-time-limits";

const WORK_MS = 55_000;

const manualBudget = () => {
  let elapsed = 0;
  const expiry = new AbortController();
  const caller = new AbortController();
  const budget = createRequestBudget({
    workMs: WORK_MS,
    signal: caller.signal,
    clock: { now: () => elapsed, expiry: () => expiry.signal },
  });
  return {
    budget,
    caller,
    advance: (ms: number) => {
      elapsed += ms;
      if (elapsed >= WORK_MS) {
        expiry.abort();
      }
    },
  };
};

const storageFailure = new HandlerError({
  status: 500,
  message: "The document could not be read",
});

describe("a request's time budget", () => {
  test("gives each wait only what the ones before it left", () => {
    const { advance, budget } = manualBudget();
    expect(budget.remaining()).toEqual(Result.ok(WORK_MS));
    advance(40_000.5);
    expect(budget.remaining()).toEqual(Result.ok(14_999));
    expect(budget.remaining(14_999).isOk()).toBe(true);
    expect(budget.remaining(15_000).isErr()).toBe(true);
  });

  for (const spentMs of [WORK_MS, WORK_MS + 5000]) {
    test(`refuses a wait after ${String(spentMs)} ms instead of naming none left`, () => {
      const { advance, budget } = manualBudget();
      advance(spentMs);
      const left = budget.remaining();
      expect(Result.isError(left) && left.error).toBeInstanceOf(
        RequestOutOfTimeError,
      );
      expect(budget.signal.aborted).toBe(true);
    });
  }

  test("ends with its caller", () => {
    const { budget, caller } = manualBudget();
    caller.abort();
    expect(budget.signal.aborted).toBe(true);
  });

  test("a step that broke because the time was up says so", () => {
    const { advance, budget } = manualBudget();
    expect(budget.explain(storageFailure)).toBe(storageFailure);
    advance(WORK_MS);
    expect(budget.explain(storageFailure)).toBeInstanceOf(
      RequestOutOfTimeError,
    );
  });

  test("a refused input and a late model keep their own words", () => {
    const { advance, budget } = manualBudget();
    advance(WORK_MS);
    for (const error of [
      new HandlerError({ status: 422, message: "The file has no text" }),
      new ModelDeadlineExceededError({ deadlineMs: WORK_MS }),
    ]) {
      expect(budget.explain(error)).toBe(error);
    }
  });
});

test("a caller waits as declared, and never longer than the edge does", () => {
  expect(callerTimeoutFor(50_000)).toBe(50_000);
  expect(callerTimeoutFor(300_000)).toBe(EDGE_RESPONSE_LIMIT_MS);
});
