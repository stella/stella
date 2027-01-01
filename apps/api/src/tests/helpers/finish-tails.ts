import { expect, spyOn } from "bun:test";

import { settledWithin } from "@stll/test-kit";

import { versionDiffWork } from "@/api/lib/entity-versions/version-diff-work";
import * as derivativeOwner from "@/api/lib/file-derivative-queue";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

// Read once, before any spy: a spy left by a fixture that never got to restore
// it would otherwise end up calling itself.
const derivative = derivativeOwner.enqueuePdfDerivativeOrMarkFailed;
const attemptDiff = versionDiffWork.attempt;

type TailOutcome = { type: "success" } | { type: "failure"; error: unknown };

/**
 * Observes the work an edit-session finish leaves running after it answers,
 * through its existing callable boundary. A fixture waits for it before it
 * deletes the rows that work still writes.
 */
export const observeFinishTails = (fileType: "docx" | "pdf" = "docx") => {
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
    <TArgs extends unknown[]>(run: (...args: TArgs) => Promise<unknown>) =>
    async (...args: TArgs) => {
      try {
        await run(...args);
        settle({ type: "success" });
      } catch (error) {
        settle({ type: "failure", error });
        throw error;
      }
    };
  const derivativeSpy = spyOn(
    derivativeOwner,
    "enqueuePdfDerivativeOrMarkFailed",
  ).mockImplementation(
    committedEnqueue("enqueuePdfDerivativeOrMarkFailed", observed(derivative)),
  );
  const restoreSpies = [() => derivativeSpy.mockRestore()];
  if (fileType === "docx") {
    // The attempt also ends when a matter closed since leaves nothing to
    // compare, so the wait follows the attempt rather than the comparison.
    const diffSpy = spyOn(versionDiffWork, "attempt").mockImplementation(
      async (...args) => {
        const outcome = await attemptDiff(...args);
        settle(
          outcome.isErr()
            ? { type: "failure", error: outcome.error }
            : { type: "success" },
        );
        return outcome;
      },
    );
    restoreSpies.push(() => diffSpy.mockRestore());
  }
  return {
    /** Waits for every task of `finishes` published versions to succeed. */
    settled: async (finishes: number) => {
      const count = finishes * restoreSpies.length;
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
      for (const restore of restoreSpies) {
        restore();
      }
    },
  };
};
