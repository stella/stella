import { afterEach, describe, expect, jest, test } from "bun:test";

import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { startAwakeTimer } from "./awake-timer";

const DURATION_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;

/** A timer on a computer whose clock the test moves, awake or asleep. */
const timerOn = () => {
  jest.useFakeTimers();
  let now = 1_000_000;
  let elapsed = 0;
  const cancel = startAwakeTimer({
    clock: () => now,
    durationMs: DURATION_MS,
    onElapsed: () => {
      elapsed += 1;
    },
  });
  return {
    cancel,
    elapsed: () => elapsed,
    awake: (ms: number) => {
      for (let passed = 0; passed < ms; passed += 1000) {
        now += 1000;
        jest.advanceTimersByTime(1000);
      }
    },
    /** The clock runs on; a timer due meanwhile fires once it wakes. */
    asleep: (ms: number) => {
      now += ms;
    },
    setClock: (ms: number) => {
      now += ms;
    },
  };
};

afterEach(() => {
  restoreRealTimers();
});

describe("a wait that counts only while the computer is awake", () => {
  test("ends after its duration, once", () => {
    const timer = timerOn();
    timer.awake(DURATION_MS - 1000);
    expect(timer.elapsed()).toBe(0);
    timer.awake(1000);
    expect(timer.elapsed()).toBe(1);
    timer.awake(DURATION_MS);
    expect(timer.elapsed()).toBe(1);
  });

  test("starts over after a sleep instead of ending as the computer wakes", () => {
    const timer = timerOn();
    timer.awake(DURATION_MS - 60_000);
    timer.asleep(3 * HOUR_MS);
    // The check that notices the sleep starts the whole wait over.
    timer.awake(DURATION_MS);
    expect(timer.elapsed()).toBe(0);
    timer.awake(15_000);
    expect(timer.elapsed()).toBe(1);
  });

  test("a clock set back neither ends the wait early nor keeps it from ending", () => {
    const timer = timerOn();
    timer.awake(DURATION_MS / 2);
    timer.setClock(-HOUR_MS);
    timer.awake(DURATION_MS / 2 - 1000);
    expect(timer.elapsed()).toBe(0);
    timer.awake(16_000);
    expect(timer.elapsed()).toBe(1);
  });

  test("never ends once cancelled", () => {
    const timer = timerOn();
    timer.awake(DURATION_MS / 2);
    timer.cancel();
    timer.awake(2 * DURATION_MS);
    expect(timer.elapsed()).toBe(0);
  });
});
