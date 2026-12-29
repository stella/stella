import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  type BoundedRequestStep,
  runBoundedRequestStep,
  startBoundedRequestStep,
} from "./request-latency-budget";

/**
 * A clock the test advances by hand: timers and step answers are events at
 * virtual instants, run in order, each followed by the continuations it
 * released.
 */
const virtualClock = () => {
  let now = 0;
  let sequence = 0;
  const events: { at: number; order: number; run: () => void }[] = [];
  const at = (instant: number, run: () => void) => {
    sequence += 1;
    const event = { at: instant, order: sequence, run };
    events.push(event);
    return () => {
      const index = events.indexOf(event);
      if (index !== -1) {
        events.splice(index, 1);
      }
    };
  };
  // Twenty turns of the microtask queue: the continuations a settle released.
  const drain = async (turns = 20): Promise<void> => {
    if (turns === 0) {
      return;
    }
    await Promise.resolve();
    await drain(turns - 1);
  };
  /** Runs the earliest event due by `until`, then the next, in time order. */
  const runNext = async (until: number): Promise<void> => {
    await drain();
    const next = events
      .filter((event) => event.at <= until)
      .toSorted((left, right) => left.at - right.at || left.order - right.order)
      .at(0);
    if (next === undefined) {
      now = Math.max(now, until);
      return;
    }
    events.splice(events.indexOf(next), 1);
    now = next.at;
    next.run();
    await runNext(until);
  };
  return {
    now: () => now,
    at,
    scheduleTimeout: (callback: () => void, delayMs: number) =>
      at(now + delayMs, callback),
    /** Runs every event up to `until`, in time order. */
    runUntil: runNext,
  };
};

type StepEnding = { ok: true; value: number } | { ok: false; reason: string };

/** A step that answers `durationMs` after it starts, unless aborted first. */
const timedStep = (
  clock: ReturnType<typeof virtualClock>,
  durationMs: number,
  ending: StepEnding,
) => {
  const seen = { aborted: false };
  const operation = async (signal: AbortSignal) =>
    await new Promise<number>((resolve, reject) => {
      const cancel = clock.at(clock.now() + durationMs, () => {
        if (ending.ok) {
          resolve(ending.value);
        } else {
          reject(new Error(ending.reason));
        }
      });
      signal.addEventListener(
        "abort",
        () => {
          seen.aborted = true;
          cancel();
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error("aborted"),
          );
        },
        { once: true },
      );
    });
  return { operation, seen };
};

const statusOf = (step: BoundedRequestStep<number>) => {
  switch (step.status) {
    case "complete":
      return { status: "complete", value: step.value };
    case "degraded":
      return { status: "degraded", budgetMs: step.budgetMs };
    case "failed":
      return { status: "failed", reason: String(step.error) };
    default:
      step satisfies never;
      return panic("Unhandled bounded step");
  }
};

const LABEL = "case-law-term-decision-counts" as const;

describe("a bounded step started before it is needed", () => {
  test("a step started early answers as the same step started at settle, or completes where that one ran out", async () => {
    await assertProperty(
      "a step started early answers as the same step started at settle, or completes where that one ran out",
      fc.asyncProperty(
        fc.record({
          // Odd durations and even budgets and leads never tie a deadline.
          durationMs: fc
            .integer({ min: 0, max: 60 })
            .map((half) => 2 * half + 1),
          leadMs: fc.integer({ min: 0, max: 30 }).map((half) => 2 * half),
          budgetMs: fc.integer({ min: 1, max: 30 }).map((half) => 2 * half),
          ending: fc.oneof(
            fc.record({ ok: fc.constant(true as const), value: fc.integer() }),
            fc.record({
              ok: fc.constant(false as const),
              reason: fc.constant("refused"),
            }),
          ),
        }),
        async ({ durationMs, leadMs, budgetMs, ending }) => {
          // Today: the step starts where the counts are needed.
          const todayClock = virtualClock();
          const today = timedStep(todayClock, durationMs, ending);
          const todayAnswer = runBoundedRequestStep(today.operation, {
            label: LABEL,
            budgetMs,
            scheduleTimeout: todayClock.scheduleTimeout,
          });
          await todayClock.runUntil(durationMs + budgetMs);
          const todayStep = statusOf(await todayAnswer);

          // Early: the same step, started `leadMs` before it is needed.
          const earlyClock = virtualClock();
          const early = timedStep(earlyClock, durationMs, ending);
          using started = startBoundedRequestStep(early.operation, {
            label: LABEL,
          });
          await earlyClock.runUntil(leadMs);
          const earlyAnswer = started.settle({
            budgetMs,
            scheduleTimeout: earlyClock.scheduleTimeout,
          });
          await earlyClock.runUntil(leadMs + durationMs + budgetMs);
          const earlyStep = statusOf(await earlyAnswer);

          if (todayStep.status === "degraded") {
            // Abandoned exactly when the step outlasts its lead and budget,
            // never sooner than today.
            expect(earlyStep.status === "degraded").toBe(
              durationMs > leadMs + budgetMs,
            );
            expect(early.seen.aborted).toBe(earlyStep.status === "degraded");
            if (earlyStep.status !== "degraded") {
              expect(earlyStep).toEqual(
                statusOf(
                  ending.ok
                    ? { status: "complete", value: ending.value }
                    : { status: "failed", error: new Error(ending.reason) },
                ),
              );
            }
          } else {
            expect(earlyStep).toEqual(todayStep);
            expect(early.seen.aborted).toBe(false);
          }
          expect(today.seen.aborted).toBe(todayStep.status === "degraded");
        },
      ),
    );
  });

  test("leaving its scope before settling it aborts the step", async () => {
    const clock = virtualClock();
    const step = timedStep(clock, 10, { ok: true, value: 1 });
    {
      using started = startBoundedRequestStep(step.operation, {
        label: LABEL,
      });
      expect(started.startedAt).toBeGreaterThan(0);
    }
    await clock.runUntil(20);
    expect(step.seen.aborted).toBe(true);
  });
});

describe("when a step started early is due", () => {
  test("its due signal resolves at settle, not before", async () => {
    let due = false;
    using started = startBoundedRequestStep(
      async (_signal, whenDue) => {
        await whenDue;
        due = true;
        return 1;
      },
      { label: LABEL },
    );
    await Promise.resolve();
    expect(due).toBe(false);
    expect(await started.settle({ budgetMs: 1000 })).toMatchObject({
      status: "complete",
      value: 1,
    });
    expect(due).toBe(true);
  });
});
