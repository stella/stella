import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";

import {
  type ReconciliationTurn,
  runBoundedReconciliationTurn,
} from "./reconciliation-turn";

const MINUTE_MS = 60_000;
const SOURCE_ID = createSafeId<"caseLawSource">();

/** Timers that fire only when the test moves the clock past them. */
const manualClock = () => {
  let nowMs = 0;
  const pending = new Set<{ at: number; fire: () => void }>();
  return {
    nowMs: () => nowMs,
    waitForTimer: async (delayMs: number, signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        const entry = { at: nowMs + delayMs, fire: resolve };
        pending.add(entry);
        signal.addEventListener(
          "abort",
          () => {
            pending.delete(entry);
            resolve();
          },
          { once: true },
        );
      });
    },
    advanceTo: async (targetMs: number) => {
      nowMs = targetMs;
      for (const entry of pending) {
        if (entry.at <= nowMs) {
          pending.delete(entry);
          entry.fire();
        }
      }
      // Let the fired timers' continuations run before the next step.
      for (let tick = 0; tick < 20; tick += 1) {
        await Promise.resolve();
      }
    },
  };
};

/** Work that only ends once the turn cancels it. */
const untilCancelled = async (turn: ReconciliationTurn): Promise<never> =>
  await new Promise<never>((_resolve, reject) => {
    turn.signal.addEventListener(
      "abort",
      () => {
        reject(new Error("The turn cancelled its work"));
      },
      { once: true },
    );
  });

const run = async (
  clock: ReturnType<typeof manualClock>,
  work: (turn: ReconciliationTurn) => Promise<{ type: string }>,
) =>
  await runBoundedReconciliationTurn({
    adapterKey: "test-adapter",
    sourceId: SOURCE_ID,
    nowMs: clock.nowMs,
    workWindowMs: 30 * MINUTE_MS,
    settlementWindowMs: MINUTE_MS,
    databaseWindowMs: MINUTE_MS,
    planningWindowMs: MINUTE_MS,
    waitForTimer: clock.waitForTimer,
    work,
  });

const events = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map(([event]) => event);

afterEach(() => {
  mock.restore();
});

test("a turn stopped while it waits for admission is logged as held, not wedged", async () => {
  const info = spyOn(logger, "info");
  const warn = spyOn(logger, "warn");
  const clock = manualClock();
  const turn = run(clock, async (active) => {
    active.enter("admission", 30 * MINUTE_MS);
    return await untilCancelled(active);
  });
  await clock.advanceTo(0);
  await clock.advanceTo(30 * MINUTE_MS);
  expect(await turn).toMatchObject({
    type: "aborted",
    cause: { type: "phase-wedge", phase: "admission" },
  });
  expect(info).toHaveBeenCalledWith(
    "case_law.reconciliation.turn_held_at_admission",
    expect.objectContaining({
      adapterKey: "test-adapter",
      phase: "admission",
      reason: "phase-wedge",
      durationMs: 30 * MINUTE_MS,
    }),
  );
  expect(events(warn)).not.toContain("case_law.reconciliation.turn_wedged");
  expect(events(warn)).not.toContain("case_law.reconciliation.turn_expired");
});

test("a turn that stops making progress after admission is still a wedge", async () => {
  const info = spyOn(logger, "info");
  const warn = spyOn(logger, "warn");
  const clock = manualClock();
  const turn = run(clock, async (active) => {
    active.enter("admission", 30 * MINUTE_MS);
    active.enter("planning", MINUTE_MS);
    return await untilCancelled(active);
  });
  await clock.advanceTo(0);
  await clock.advanceTo(MINUTE_MS);
  expect(await turn).toMatchObject({
    type: "aborted",
    cause: { type: "phase-wedge", phase: "planning" },
  });
  expect(warn).toHaveBeenCalledWith(
    "case_law.reconciliation.turn_wedged",
    expect.objectContaining({ phase: "planning", reason: "phase-wedge" }),
  );
  expect(events(info)).not.toContain(
    "case_law.reconciliation.turn_held_at_admission",
  );
});
