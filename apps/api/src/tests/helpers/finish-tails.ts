import { Result } from "better-result";
import { expect, spyOn } from "bun:test";

import { settledWithin } from "@stll/test-kit";

import * as diffOwner from "@/api/lib/entity-versions/compute-version-diff";
import * as derivativeOwner from "@/api/lib/file-derivative-queue";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

// Read once, before any spy: a spy left by a fixture that never got to restore
// it would otherwise end up calling itself.
const derivative = derivativeOwner.enqueuePdfDerivativeOrMarkFailed;
const diff = diffOwner.computeVersionDiffStats;

type TailOutcome = { type: "success" } | { type: "failure"; error: unknown };

/**
 * Observes the work an edit-session finish leaves running after it answers,
 * through its existing callable boundary. A fixture waits for it before it
 * deletes the rows that work still writes.
 */
export const observeFinishTails = () => {
  const outcomes: TailOutcome[] = [];
  const waiting: { count: number; resolve: () => void }[] = [];
  const settle = (outcome: TailOutcome) => {
    outcomes.push(outcome);
    for (const { count, resolve } of waiting) {
      if (outcomes.length >= count) {
        resolve();
      }
    }
  };
  const observed =
    <TArgs extends unknown[], TValue>(
      run: (...args: TArgs) => Promise<TValue>,
      outcomeOf: (value: TValue) => TailOutcome,
    ) =>
    async (...args: TArgs) => {
      try {
        const value = await run(...args);
        settle(outcomeOf(value));
        return value;
      } catch (error) {
        settle({ type: "failure", error });
        throw error;
      }
    };
  const spies = [
    spyOn(
      derivativeOwner,
      "enqueuePdfDerivativeOrMarkFailed",
    ).mockImplementation(
      committedEnqueue(
        "enqueuePdfDerivativeOrMarkFailed",
        observed(derivative, () => ({ type: "success" })),
      ),
    ),
    spyOn(diffOwner, "computeVersionDiffStats").mockImplementation(
      observed(diff, (counted) =>
        Result.isError(counted)
          ? { type: "failure", error: counted.error }
          : { type: "success" },
      ),
    ),
  ];
  return {
    /** Waits for every task of `finishes` published versions to succeed. */
    settled: async (finishes: number) => {
      const count = finishes * spies.length;
      if (outcomes.length < count) {
        const done = Promise.withResolvers<undefined>();
        waiting.push({ count, resolve: () => done.resolve(undefined) });
        await settledWithin(done.promise, {
          description: "edit-session finish background completion",
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        });
      }
      expect(outcomes).toEqual(
        Array.from({ length: count }, () => ({ type: "success" })),
      );
    },
    restore: () => {
      for (const spy of spies) {
        spy.mockRestore();
      }
    },
  };
};
