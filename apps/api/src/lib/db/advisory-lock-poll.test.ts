import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  type AdvisoryLockLine,
  jitteredAdvisoryLockPollMs,
  maxAdvisoryLockPollMs,
  pollAdvisoryLock,
  pollAdvisoryLockInLine,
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

/** A line whose lock is granted at the try `grantAt` counts to. */
const recordingLine = ({
  grantAt,
  leaveFails = false,
}: {
  grantAt: number | null;
  leaveFails?: boolean;
}) => {
  const calls: string[] = [];
  let tries = 0;
  const granted = async (name: string) => {
    calls.push(name);
    tries += 1;
    return await Promise.resolve(grantAt !== null && tries >= grantAt);
  };
  const line: AdvisoryLockLine = {
    tryBehindLine: async () => await granted("behind"),
    tryInLine: async () => await granted("inLine"),
    enter: async () => {
      calls.push("enter");
      return await Promise.resolve(true);
    },
    leave: async () => {
      calls.push("leave");
      await Promise.resolve();
      if (leaveFails) {
        throw new Error("The leave statement failed");
      }
    },
  };
  return { calls, line };
};

describe("pollAdvisoryLockInLine", () => {
  test("a first try that is granted never joins the line", async () => {
    const { calls, line } = recordingLine({ grantAt: 1 });
    const outcome = await pollAdvisoryLockInLine({
      line,
      waitMs: 5000,
      ...fakeTime(),
    });
    expect(outcome.status).toBe("held");
    expect(calls).toEqual(["behind"]);
  });

  test("a refused first try joins, tries from the line and leaves once held", async () => {
    const { calls, line } = recordingLine({ grantAt: 3 });
    const queued: string[] = [];
    const outcome = await pollAdvisoryLockInLine({
      line,
      waitMs: 5000,
      onQueued: async () => {
        queued.push("queued");
        await Promise.resolve();
      },
      ...fakeTime(),
    });
    expect(outcome.status).toBe("held");
    expect(calls).toEqual(["behind", "enter", "inLine", "inLine", "leave"]);
    expect(queued).toEqual(["queued"]);
  });

  test("a wait that runs out leaves the line", async () => {
    const { calls, line } = recordingLine({ grantAt: null });
    const outcome = await pollAdvisoryLockInLine({
      line,
      waitMs: 2000,
      random: () => 0.5,
      ...fakeTime(),
    });
    expect(outcome.status).toBe("timed-out");
    expect(calls.at(-1)).toBe("leave");
    expect(calls.filter((call) => call === "leave")).toHaveLength(1);
  });

  test("an abort during the sleep between tries leaves the line and raises the abort", async () => {
    const { calls, line } = recordingLine({ grantAt: null });
    const reason = new Error("The caller stopped waiting");
    const refusal = await rejectionOf(
      pollAdvisoryLockInLine({
        line,
        waitMs: 5000,
        now: () => 0,
        sleep: async () => await Promise.reject(reason),
      }),
    );
    expect(refusal).toBe(reason);
    expect(calls).toEqual(["behind", "enter", "leave"]);
  });

  test("a failed leave after a failed wait does not hide the wait's error", async () => {
    const { calls, line } = recordingLine({ grantAt: null, leaveFails: true });
    const reason = new Error("The caller stopped waiting");
    const refusal = await rejectionOf(
      pollAdvisoryLockInLine({
        line,
        waitMs: 5000,
        now: () => 0,
        sleep: async () => await Promise.reject(reason),
      }),
    );
    expect(refusal).toBe(reason);
    expect(calls.at(-1)).toBe("leave");
  });

  test("a failed leave after a held wait is raised", async () => {
    const { line } = recordingLine({ grantAt: 2, leaveFails: true });
    const refusal = await rejectionOf(
      pollAdvisoryLockInLine({ line, waitMs: 5000, ...fakeTime() }),
    );
    expect(refusal).toMatchObject({ message: "The leave statement failed" });
  });
});
