import { expect, spyOn, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { logger } from "@/api/lib/observability/logger";
import { runIndependentSteps } from "@/api/lib/scheduler/independent-steps";

const FAILURES = {
  first: new TypeError("the first step failed"),
  second: new RangeError("the second step failed"),
};

/** Runs both steps, those named failing, and says what ran and was logged. */
const runWith = async (failing: readonly (keyof typeof FAILURES)[]) => {
  const ran: string[] = [];
  const error = spyOn(logger, "error").mockImplementation(() => {});
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  const step = (name: keyof typeof FAILURES) => ({
    name,
    run: async () => {
      ran.push(name);
      await (failing.includes(name)
        ? Promise.reject(FAILURES[name])
        : Promise.resolve());
    },
  });
  try {
    const [outcome] = await Promise.allSettled([
      runIndependentSteps({
        logger,
        signal: new AbortController().signal,
        steps: [step("first"), step("second")],
      }),
    ]);
    return {
      ran,
      reported: [...error.mock.calls, ...warn.mock.calls].map(
        ([event, attributes]) => [event, attributes?.["scheduler.step"]],
      ),
      outcome,
    };
  } finally {
    error.mockRestore();
    warn.mockRestore();
  }
};

test("every step has its turn whichever other one fails, and every failure is reported", async () => {
  const both = ["first", "second"];
  expect(await runWith([])).toMatchObject({
    ran: both,
    reported: [],
    outcome: { status: "fulfilled" },
  });
  for (const failing of ["first", "second"] as const) {
    const { ran, reported, outcome } = await runWith([failing]);
    expect(ran).toEqual(both);
    expect(reported).toEqual([["scheduler.step_failed", failing]]);
    // The step's own error, so its grade is not lost.
    expect(outcome).toEqual({ status: "rejected", reason: FAILURES[failing] });
  }
  const { ran, reported, outcome } = await runWith(["first", "second"]);
  expect(ran).toEqual(both);
  expect(reported).toEqual([
    ["scheduler.step_failed", "first"],
    ["scheduler.step_failed", "second"],
  ]);
  expect(outcome).toEqual({
    status: "rejected",
    reason: expect.objectContaining({
      errors: [FAILURES.first, FAILURES.second],
    }),
  });
});

test("an abort ends the task before its next step and is no step's failure", async () => {
  const controller = new AbortController();
  const reason = new DOMException("stopped", "AbortError");
  const ran: string[] = [];
  const rejection = await rejectionOf(
    runIndependentSteps({
      logger,
      signal: controller.signal,
      steps: [
        {
          name: "first",
          run: async () => {
            ran.push("first");
            controller.abort(reason);
            await Promise.reject(FAILURES.first);
          },
        },
        {
          name: "second",
          run: async () => {
            ran.push("second");
            await Promise.resolve();
          },
        },
      ],
    }),
  );
  expect(rejection).toBe(reason);
  expect(ran).toEqual(["first"]);
});
