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
  const listeners: (() => void)[] = [];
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
  /** The same line, subscribed to its holder's release signal. */
  const listening: AdvisoryLockLine = {
    ...line,
    listen: async (onRelease) => {
      calls.push("listen");
      listeners.push(onRelease);
      return await Promise.resolve(async () => {
        calls.push("unlisten");
        listeners.splice(listeners.indexOf(onRelease), 1);
        await Promise.resolve();
      });
    },
  };
  /** The holder announces a release to everyone listening. */
  const announceRelease = () => {
    for (const onRelease of listeners) {
      onRelease();
    }
  };
  return { calls, line, listening, listeners, announceRelease };
};

/** A pause that never ends by itself: only a release signal ends it. */
const endlessPause = (onPause: () => void) => {
  const pauses: number[] = [];
  return {
    pauses,
    now: () => 0,
    sleep: async (milliseconds: number) => {
      pauses.push(milliseconds);
      onPause();
      await new Promise<void>(() => {
        // Never settles.
      });
    },
  };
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

  test("a release announced during a pause ends it, so the next try runs at once", async () => {
    const line = recordingLine({ grantAt: 3 });
    const time = endlessPause(line.announceRelease);
    const outcome = await pollAdvisoryLockInLine({
      line: line.listening,
      waitMs: 5000,
      ...time,
    });
    expect(outcome.status).toBe("held");
    expect(line.calls).toEqual([
      "behind",
      "enter",
      "listen",
      "inLine",
      "inLine",
      "unlisten",
      "leave",
    ]);
    // The first pause is skipped, since a release may have come before the
    // LISTEN; the second is ended by the announcement.
    expect(time.pauses).toHaveLength(1);
    expect(line.listeners).toEqual([]);
  });

  test("a release announced during a try skips the next pause", async () => {
    const line = recordingLine({ grantAt: 4 });
    let pauses = 0;
    const outcome = await pollAdvisoryLockInLine({
      line: {
        ...line.listening,
        tryInLine: async () => {
          const granted = await line.listening.tryInLine();
          line.announceRelease();
          return granted;
        },
      },
      waitMs: 5000,
      now: () => 0,
      sleep: async () => {
        pauses += 1;
        await Promise.reject(new Error("No pause may be slept"));
      },
    });
    expect(outcome.status).toBe("held");
    expect(pauses).toBe(0);
  });

  test("a wait that stops on an abort stops listening before it leaves", async () => {
    const line = recordingLine({ grantAt: null });
    const reason = new Error("The caller stopped waiting");
    const refusal = await rejectionOf(
      pollAdvisoryLockInLine({
        line: line.listening,
        waitMs: 5000,
        now: () => 0,
        sleep: async () => await Promise.reject(reason),
      }),
    );
    expect(refusal).toBe(reason);
    expect(line.calls).toEqual([
      "behind",
      "enter",
      "listen",
      "inLine",
      "unlisten",
      "leave",
    ]);
    expect(line.listeners).toEqual([]);
  });

  test("a failed leave after a held wait is raised", async () => {
    const { line } = recordingLine({ grantAt: 2, leaveFails: true });
    const refusal = await rejectionOf(
      pollAdvisoryLockInLine({ line, waitMs: 5000, ...fakeTime() }),
    );
    expect(refusal).toMatchObject({ message: "The leave statement failed" });
  });
});
