import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  jitteredAdvisoryLockPollMs,
  maxAdvisoryLockPollMs,
  pollAdvisoryLock,
} from "@/api/lib/db/advisory-lock-poll";

/** A clock that only the injected sleep moves. */
const fakeTime = () => {
  const state = { now: 0, sleeps: [] as number[] };
  return {
    state,
    now: () => state.now,
    sleep: async (milliseconds: number) => {
      state.sleeps.push(milliseconds);
      state.now += milliseconds;
      await Promise.resolve();
    },
  };
};

describe("pollAdvisoryLock", () => {
  test("a free lock is taken at the first try without sleeping", async () => {
    const time = fakeTime();
    const attempts: number[] = [];
    const outcome = await pollAdvisoryLock({
      tryLock: async (attempt) => {
        attempts.push(attempt);
        return await Promise.resolve(true);
      },
      waitMs: 5000,
      ...time,
    });
    expect(outcome).toEqual({ status: "held", waitedMs: 0 });
    expect(attempts).toEqual([0]);
    expect(time.state.sleeps).toEqual([]);
  });

  test("a refused try sleeps a jittered interval before the next", async () => {
    const time = fakeTime();
    const randoms = [0, 0.999999, 0.5];
    const outcome = await pollAdvisoryLock({
      tryLock: async (attempt) => await Promise.resolve(attempt === 3),
      waitMs: null,
      random: () => randoms.shift() ?? 0.5,
      intervalMs: 1000,
      ...time,
    });
    expect(time.state.sleeps).toEqual([750, 1250, 1000]);
    expect(outcome).toEqual({ status: "held", waitedMs: 3000 });
  });

  test("the last pause is cut to the deadline and one final try lands on it", async () => {
    const time = fakeTime();
    const attempts: number[] = [];
    const outcome = await pollAdvisoryLock({
      tryLock: async (attempt) => {
        attempts.push(attempt);
        return await Promise.resolve(false);
      },
      waitMs: 1500,
      random: () => 0.5,
      intervalMs: 1000,
      ...time,
    });
    expect(time.state.sleeps).toEqual([1000, 500]);
    expect(attempts).toEqual([0, 1, 2]);
    expect(outcome).toEqual({ status: "timed-out", waitedMs: 1500 });
  });

  test("a rejected sleep stops the wait with its reason", async () => {
    const reason = new DOMException("stopped", "AbortError");
    const rejected = await rejectionOf(
      pollAdvisoryLock({
        tryLock: async () => await Promise.resolve(false),
        waitMs: null,
        now: () => 0,
        sleep: async () => {
          throw reason;
        },
      }),
    );
    expect(rejected).toBe(reason);
  });

  test("every pause stays within a quarter of the interval", () => {
    for (const random of [0, 0.25, 0.5, 0.75, 0.999999]) {
      const pause = jitteredAdvisoryLockPollMs(1000, () => random);
      expect(pause).toBeGreaterThanOrEqual(750);
      expect(pause).toBeLessThanOrEqual(maxAdvisoryLockPollMs(1000));
    }
  });
});
