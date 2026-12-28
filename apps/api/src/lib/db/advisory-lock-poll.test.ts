import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  type AdvisoryLockLine,
  callGivingWay,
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

describe("callGivingWay", () => {
  /** Answers each question in turn, then ends the call through `answered`. */
  const questions = (answers: readonly (boolean | Error)[]) => {
    const remaining = [...answers];
    const answered = Promise.withResolvers<undefined>();
    const failures: unknown[] = [];
    return {
      answered: answered.promise,
      failures,
      options: {
        captureQuestionFailure: async (failure: unknown) => {
          failures.push(failure);
          await Promise.resolve();
        },
        isWaitedFor: async () => {
          const answer = remaining.shift() ?? false;
          if (remaining.length === 0) {
            answered.resolve(undefined);
          }
          return answer instanceof Error
            ? await Promise.reject(answer)
            : await Promise.resolve(answer);
        },
        pause: async () => await Promise.resolve(),
      },
    };
  };
  const untilStopped = async (stop: AbortSignal) => {
    const stopped = Promise.withResolvers<undefined>();
    stop.addEventListener("abort", () => {
      stopped.resolve(undefined);
    });
    await stopped.promise;
  };

  test("stops the call for a waiter and returns once it has ended", async () => {
    const { options } = questions([false, true]);
    const events: string[] = [];
    const outcome = await callGivingWay({
      ...options,
      call: async (stop) => {
        await untilStopped(stop);
        events.push("call ended");
        stop.throwIfAborted();
      },
    });
    events.push("returned");
    expect(outcome).toEqual({ status: "gave-way" });
    expect(events).toEqual(["call ended", "returned"]);
  });

  test("keeps an answer that was complete when the stop came", async () => {
    const { options } = questions([true]);
    const outcome = await callGivingWay({
      ...options,
      call: async (stop) => {
        await untilStopped(stop);
        return "complete";
      },
    });
    expect(outcome).toEqual({ status: "settled", value: "complete" });
  });

  test("a question that fails is recorded once and stops nothing", async () => {
    const lost = new TypeError("The question failed");
    const { answered, failures, options } = questions([lost, lost, lost]);
    const outcome = await callGivingWay({
      ...options,
      call: async (stop) => {
        await answered;
        return stop.aborted;
      },
    });
    expect(outcome).toEqual({ status: "settled", value: false });
    expect(failures).toEqual([lost]);
  });

  test("a call that fails while nobody waits fails as itself", async () => {
    const refused = new TypeError("The provider refused");
    const { options } = questions([]);
    const failure = await rejectionOf(
      callGivingWay({
        ...options,
        call: async () => await Promise.reject(refused),
      }),
    );
    expect(failure).toBe(refused);
  });

  test("a call that fails while a question is under way fails as itself", async () => {
    const refused = new TypeError("The provider refused");
    const asking = Promise.withResolvers<undefined>();
    const callEnded = Promise.withResolvers<undefined>();
    const failure = await rejectionOf(
      callGivingWay({
        call: async () => {
          await asking.promise;
          return await Promise.reject(refused);
        },
        captureQuestionFailure: async () => await Promise.resolve(),
        // Its answer comes only after the call has failed.
        isWaitedFor: async () => {
          asking.resolve(undefined);
          await callEnded.promise;
          return true;
        },
        pause: async (_milliseconds, ended) => {
          ended.addEventListener("abort", () => {
            callEnded.resolve(undefined);
          });
          await Promise.resolve();
        },
      }),
    );
    expect(failure).toBe(refused);
  });

  test("asks nothing after the call has ended", async () => {
    let asked = 0;
    const outcome = await callGivingWay({
      call: async () => await Promise.resolve("done"),
      captureQuestionFailure: async () => await Promise.resolve(),
      isWaitedFor: async () => {
        asked += 1;
        return await Promise.resolve(true);
      },
      // As the real pause: it ends with the call, by rejecting.
      pause: async (_milliseconds, ended) => {
        await untilStopped(ended);
        ended.throwIfAborted();
      },
    });
    expect(outcome).toEqual({ status: "settled", value: "done" });
    expect(asked).toBe(0);
  });
});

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
  // Resolves once the waiter has called its stop, however late.
  const stopped = Promise.withResolvers<undefined>();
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
    retire: async () => {
      calls.push("retire");
      await Promise.resolve();
    },
  };
  /** Every line failure the wait captured instead of raising. */
  const captured: unknown[] = [];
  const captureLineFailure = async (failure: unknown) => {
    calls.push("capture");
    captured.push(failure);
    await Promise.resolve();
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
        stopped.resolve(undefined);
        await Promise.resolve();
      });
    },
  };
  /**
   * The line with a listener that misbehaves: `subscribed` settles the
   * subscription (a rejection is a failed connect or LISTEN, a promise that
   * never settles a hung one), and `stop` is what unsubscribing does.
   */
  const listeningWith = ({
    subscribed,
    stop,
  }: {
    subscribed: () => Promise<void>;
    stop: () => Promise<void>;
  }): AdvisoryLockLine => ({
    ...line,
    listen: async () => {
      calls.push("listen");
      await subscribed();
      return async () => {
        calls.push("unlisten");
        stopped.resolve(undefined);
        await stop();
      };
    },
  });
  /** The holder announces a release to everyone listening. */
  const announceRelease = () => {
    for (const onRelease of listeners) {
      onRelease();
    }
  };
  return {
    calls,
    captured,
    captureLineFailure,
    line,
    listening,
    listeningWith,
    listeners,
    announceRelease,
    stopped: stopped.promise,
  };
};

/** For waits whose line never fails, so there is nothing to record. */
const ignoreLineFailure = async (): Promise<void> => {
  await Promise.resolve();
};

/**
 * A capture that records each failure and resolves `first` on the first,
 * for failures that arrive off the wait (a subscription that failed to
 * start or stop).
 */
const capturing = () => {
  const failures: unknown[] = [];
  const first = Promise.withResolvers<undefined>();
  return {
    failures,
    first: first.promise,
    capture: async (failure: unknown) => {
      failures.push(failure);
      first.resolve(undefined);
      await Promise.resolve();
    },
  };
};

/** A promise that never settles: a connect, LISTEN or stop that hangs. */
const hung = async (): Promise<void> => {
  await new Promise<void>(() => {
    // Never settles.
  });
};

const listenerDropped = async (): Promise<void> => {
  await Promise.reject(new Error("The listener connection dropped"));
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
      captureLineFailure: ignoreLineFailure,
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
      captureLineFailure: ignoreLineFailure,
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

  test("a failure to join retires the session and is raised, with no further try", async () => {
    const { calls, captureLineFailure, line } = recordingLine({ grantAt: 2 });
    const failure = new Error("The ticket statement failed");
    const rejected = await rejectionOf(
      pollAdvisoryLockInLine({
        line: {
          ...line,
          enter: async () => {
            calls.push("enter");
            return await Promise.reject(failure);
          },
        },
        waitMs: null,
        captureLineFailure,
        ...fakeTime(),
      }),
    );
    expect(rejected).toBe(failure);
    expect(calls).toEqual(["behind", "enter", "retire"]);
  });

  test("a wait that runs out leaves the line", async () => {
    const { calls, line } = recordingLine({ grantAt: null });
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: ignoreLineFailure,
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
        captureLineFailure: ignoreLineFailure,
        line,
        waitMs: 5000,
        now: () => 0,
        sleep: async () => await Promise.reject(reason),
      }),
    );
    expect(refusal).toBe(reason);
    expect(calls).toEqual(["behind", "enter", "leave"]);
  });

  test("a failed leave after a failed wait does not hide the wait's error: it is captured and the session retired", async () => {
    const { calls, captured, captureLineFailure, line } = recordingLine({
      grantAt: null,
      leaveFails: true,
    });
    const reason = new Error("The caller stopped waiting");
    const refusal = await rejectionOf(
      pollAdvisoryLockInLine({
        line,
        captureLineFailure,
        waitMs: 5000,
        now: () => 0,
        sleep: async () => await Promise.reject(reason),
      }),
    );
    expect(refusal).toBe(reason);
    expect(calls.slice(-3)).toEqual(["leave", "capture", "retire"]);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      message: "The leave statement failed",
    });
  });

  test("a release announced during a pause ends it, so the next try runs at once", async () => {
    const line = recordingLine({ grantAt: 3 });
    const time = endlessPause(line.announceRelease);
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: ignoreLineFailure,
      line: line.listening,
      waitMs: 5000,
      ...time,
    });
    expect(outcome.status).toBe("held");
    // Every pause here is endless, so reaching the grant proves that each
    // one was ended by the signal (or skipped after the acknowledgement).
    expect(line.calls).toEqual([
      "behind",
      "enter",
      "listen",
      "inLine",
      "inLine",
      "unlisten",
      "leave",
    ]);
    expect(line.listeners).toEqual([]);
  });

  test("a release announced during a try skips the next pause", async () => {
    const line = recordingLine({ grantAt: 4 });
    const pausedAfterTry = new Error("A pause followed an announced try");
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: ignoreLineFailure,
      line: {
        ...line.listening,
        tryInLine: async () => {
          const granted = await line.listening.tryInLine();
          line.announceRelease();
          return granted;
        },
      },
      waitMs: 5000,
      // The only pause allowed is the one before the acknowledgement, which
      // the acknowledgement ends; one right after an announced try fails.
      ...endlessPause(() => {
        if (line.calls.at(-1) === "inLine") {
          throw pausedAfterTry;
        }
      }),
    });
    expect(outcome.status).toBe("held");
    expect(line.calls.filter((call) => call === "inLine")).toHaveLength(3);
  });

  test("a wait that stops on an abort leaves the line and stops listening", async () => {
    const line = recordingLine({ grantAt: null });
    const reason = new Error("The caller stopped waiting");
    const refusal = await rejectionOf(
      pollAdvisoryLockInLine({
        captureLineFailure: ignoreLineFailure,
        line: line.listening,
        waitMs: 5000,
        now: () => 0,
        sleep: async () => await Promise.reject(reason),
      }),
    );
    expect(refusal).toBe(reason);
    expect(line.calls.filter((call) => call === "leave")).toHaveLength(1);
    // Stopped once acknowledged, even when that comes after the wait.
    await line.stopped;
    expect(line.listeners).toEqual([]);
  });

  test("a listener that fails to connect is captured and leaves plain polling, which acquires", async () => {
    const line = recordingLine({ grantAt: 3 });
    const time = fakeTime();
    const captured = capturing();
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: captured.capture,
      line: line.listeningWith({
        subscribed: listenerDropped,
        stop: async () => await Promise.resolve(),
      }),
      waitMs: 5000,
      random: () => 0.5,
      ...time,
    });
    expect(outcome.status).toBe("held");
    expect(time.state.sleeps).toEqual([1000, 1000]);
    expect(line.calls).toEqual([
      "behind",
      "enter",
      "listen",
      "inLine",
      "inLine",
      "leave",
    ]);
    await captured.first;
    expect(captured.failures).toEqual([
      expect.objectContaining({ message: "The listener connection dropped" }),
    ]);
  });

  test("a LISTEN that hangs past the deadline neither delays nor outlives the wait", async () => {
    const line = recordingLine({ grantAt: null });
    const time = fakeTime();
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: ignoreLineFailure,
      line: line.listeningWith({
        subscribed: hung,
        stop: async () => await Promise.resolve(),
      }),
      waitMs: 2000,
      random: () => 0.5,
      ...time,
    });
    expect(outcome).toEqual({ status: "timed-out", waitedMs: 2000 });
    expect(line.calls.at(-1)).toBe("leave");
    expect(line.calls.filter((call) => call === "leave")).toHaveLength(1);
    expect(line.calls).not.toContain("unlisten");
  });

  test("an acknowledgement after the wait ended stops the subscription then", async () => {
    const line = recordingLine({ grantAt: 2 });
    const acknowledged = Promise.withResolvers<undefined>();
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: ignoreLineFailure,
      line: line.listeningWith({
        subscribed: async () => {
          await acknowledged.promise;
        },
        stop: async () => await Promise.resolve(),
      }),
      waitMs: 5000,
      ...fakeTime(),
    });
    expect(outcome.status).toBe("held");
    expect(line.calls.at(-1)).toBe("leave");
    acknowledged.resolve(undefined);
    await line.stopped;
    expect(line.calls.at(-1)).toBe("unlisten");
  });

  test("a listener that drops mid-wait: the poll acquires, a failing stop skips nothing and is captured", async () => {
    const line = recordingLine({ grantAt: 3 });
    const captured = capturing();
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: captured.capture,
      line: line.listeningWith({
        subscribed: async () => await Promise.resolve(),
        stop: listenerDropped,
      }),
      waitMs: 5000,
      random: () => 0.5,
      ...fakeTime(),
    });
    expect(outcome.status).toBe("held");
    expect(line.calls.filter((call) => call === "leave")).toHaveLength(1);
    await line.stopped;
    await captured.first;
    expect(captured.failures).toEqual([
      expect.objectContaining({ message: "The listener connection dropped" }),
    ]);
  });

  test("an acknowledgement after the wait ended whose stop fails is captured", async () => {
    const line = recordingLine({ grantAt: 2 });
    const acknowledged = Promise.withResolvers<undefined>();
    const captured = capturing();
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: captured.capture,
      line: line.listeningWith({
        subscribed: async () => {
          await acknowledged.promise;
        },
        stop: listenerDropped,
      }),
      waitMs: 5000,
      ...fakeTime(),
    });
    expect(outcome.status).toBe("held");
    acknowledged.resolve(undefined);
    await captured.first;
    expect(line.calls.at(-1)).toBe("unlisten");
    expect(captured.failures).toEqual([
      expect.objectContaining({ message: "The listener connection dropped" }),
    ]);
  });

  test("a stop that hangs does not hold the acquired wait", async () => {
    const line = recordingLine({ grantAt: 3 });
    const outcome = await pollAdvisoryLockInLine({
      captureLineFailure: ignoreLineFailure,
      line: line.listeningWith({
        subscribed: async () => await Promise.resolve(),
        stop: hung,
      }),
      waitMs: 5000,
      random: () => 0.5,
      ...fakeTime(),
    });
    expect(outcome.status).toBe("held");
    expect(line.calls.filter((call) => call === "leave")).toHaveLength(1);
  });

  test("a failed leave after a held wait retires the session and is raised", async () => {
    const { calls, captured, captureLineFailure, line } = recordingLine({
      grantAt: 2,
      leaveFails: true,
    });
    const refusal = await rejectionOf(
      pollAdvisoryLockInLine({
        line,
        captureLineFailure,
        waitMs: 5000,
        ...fakeTime(),
      }),
    );
    expect(refusal).toMatchObject({ message: "The leave statement failed" });
    // Retired, so the held lock goes with the session instead of to a pool.
    expect(calls.slice(-2)).toEqual(["leave", "retire"]);
    // The caller sees this failure, so nothing is captured.
    expect(captured).toEqual([]);
  });
});
