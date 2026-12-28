/**
 * Waiting for a session-level advisory lock without a blocked backend.
 *
 * A session blocked in `pg_advisory_lock` is an active backend for
 * PostgreSQL: Performance Insights counts it as database load (wait event
 * `Lock:advisory`) for as long as it waits, although it does nothing. A
 * waiter that tries with `pg_try_advisory_lock` and sleeps in the process
 * between tries leaves its session idle, so a long wait costs one short
 * statement per interval instead of a full active session.
 *
 * The session that gets the lock is the one that tried, so whoever polls on
 * a reserved connection holds the lock on that connection exactly as the
 * blocking form did. What bare polling gives up is the server's arrival
 * order; `pollAdvisoryLockInLine` keeps it with a line of waiters beside the
 * lock (`advisoryLockLine` in aggregate-lock.ts).
 */

import { Result } from "better-result";

/** The base pause between two tries; each pause is jittered around it. */
const ADVISORY_LOCK_POLL_INTERVAL_MS = 1000;

/**
 * One pause between tries: within a quarter of the interval either side, so
 * waiters that were refused together do not try together again.
 */
export const jitteredAdvisoryLockPollMs = (
  intervalMs: number,
  random: () => number,
): number => Math.round(intervalMs * (0.75 + 0.5 * random()));

/** The longest pause `jitteredAdvisoryLockPollMs` returns for an interval. */
export const maxAdvisoryLockPollMs = (intervalMs: number): number =>
  Math.round(intervalMs * 1.25);

export type AdvisoryLockPollOptions = {
  /**
   * One non-blocking try, true once this session holds the lock. `attempt`
   * counts from 0, so an owner can treat the first try differently.
   */
  tryLock: (attempt: number) => Promise<boolean>;
  /** How long to keep trying, counted from the first try; null never gives up. */
  waitMs: number | null;
  now: () => number;
  /** Sleeps between tries; reject it (an aborted signal) to stop waiting. */
  sleep: (ms: number) => Promise<void>;
  random?: () => number;
  intervalMs?: number;
};

export type AdvisoryLockPollOutcome =
  | { status: "held"; waitedMs: number }
  | { status: "timed-out"; waitedMs: number };

/**
 * Tries until the lock is held or `waitMs` has passed. The last pause is cut
 * to the time left, so the final try lands on the deadline and a lock freed
 * just before it is still taken.
 */
export const pollAdvisoryLock = async ({
  tryLock,
  waitMs,
  now,
  sleep,
  random = Math.random,
  intervalMs = ADVISORY_LOCK_POLL_INTERVAL_MS,
}: AdvisoryLockPollOptions): Promise<AdvisoryLockPollOutcome> => {
  const startedAt = now();
  // A loop, not recursion: an unbounded wait must not grow a promise chain.
  for (let attempt = 0; ; attempt += 1) {
    if (await tryLock(attempt)) {
      return { status: "held", waitedMs: now() - startedAt };
    }
    const elapsed = now() - startedAt;
    if (waitMs !== null && elapsed >= waitMs) {
      return { status: "timed-out", waitedMs: elapsed };
    }
    const pause = jitteredAdvisoryLockPollMs(intervalMs, random);
    await sleep(waitMs === null ? pause : Math.min(pause, waitMs - elapsed));
  }
};

/** A call's own answer, or the news that it was stopped for a waiter. */
export type GiveWayOutcome<T> =
  { status: "settled"; value: T } | { status: "gave-way" };

export type GiveWayOptions<T> = {
  /** One question to the server: does somebody wait for the held lock? */
  isWaitedFor: () => Promise<boolean>;
  /** The long call. It settles soon after `stop` aborts. */
  call: (stop: AbortSignal) => Promise<T>;
  /**
   * Pauses between two questions; ends early on `ended`, whether it resolves
   * or rejects then. No question follows either way.
   */
  pause: (ms: number, ended: AbortSignal) => Promise<void>;
  /** Records the first question that failed; a failed one never stops the call. */
  captureQuestionFailure: (error: unknown) => Promise<void>;
  intervalMs?: number;
};

/**
 * Runs a long call under a held lock and stops it once somebody waits for
 * that lock. Returns only after the call has settled and no question is under
 * way, so the holder can let go at once and nothing of the call outlives the
 * lock. An answer that was complete before the stop reached it is kept.
 */
export const callGivingWay = async <T>({
  isWaitedFor,
  call,
  pause,
  captureQuestionFailure,
  intervalMs = ADVISORY_LOCK_POLL_INTERVAL_MS,
}: GiveWayOptions<T>): Promise<GiveWayOutcome<T>> => {
  const stop = new AbortController();
  const ended = new AbortController();
  const hasEnded = () => ended.signal.aborted;
  const watch = async () => {
    let captured = false;
    for (;;) {
      await pause(intervalMs, ended.signal);
      if (hasEnded()) {
        return;
      }
      const asked = await Result.tryPromise(isWaitedFor);
      // The call ended by itself meanwhile: its own answer or failure stands.
      if (hasEnded()) {
        return;
      }
      if (asked.isOk() && asked.value) {
        stop.abort();
        return;
      }
      if (asked.isErr() && !captured) {
        captured = true;
        await captureQuestionFailure(asked.error.cause);
      }
    }
  };
  const calling = async () => {
    const settled = await Result.tryPromise(
      async () => await call(stop.signal),
    );
    ended.abort();
    return settled;
  };
  const [settled] = await Promise.all([
    calling(),
    // A pause that `ended` cut short, or a failure to record a failed
    // question, must not cost the call's answer.
    Result.tryPromise(watch),
  ]);
  if (settled.isOk()) {
    return { status: "settled", value: settled.value };
  }
  if (stop.signal.aborted) {
    return { status: "gave-way" };
  }
  const { cause } = settled.error;
  return await Promise.reject(cause instanceof Error ? cause : settled.error);
};

/**
 * The line of waiters beside one lock: a waiter refused at its first try
 * holds a second key shared while it polls, and a first try is refused while
 * another session holds that key, so a holder that comes straight back never
 * overtakes a waiter already in line.
 */
export type AdvisoryLockLine = {
  /** The first try: refused while another session is in line. */
  tryBehindLine: () => Promise<boolean>;
  /** Every later try, made from the line: refused while an earlier arrival stands in it. */
  tryInLine: () => Promise<boolean>;
  /**
   * Joins the line behind everyone in it; true once this session holds its
   * place. A rejection leaves open which keys it took, so it is retired.
   */
  enter: () => Promise<boolean>;
  /** Leaves the line this session joined. */
  leave: () => Promise<void>;
  /**
   * Ends this session at once, so Postgres drops every key it holds: the
   * lock, the line key and anything else. For a session that could not join
   * or leave the line, which must never go back to a pool or on to other work.
   */
  retire: () => Promise<void>;
  /**
   * Subscribes to the holder's release signal; resolves once listening, with
   * the call that stops it. A waiter then tries again as soon as the holder
   * lets go instead of sleeping out its pause. An optimisation, never a
   * dependency: the wait never awaits it, so a subscription that fails or
   * hangs, a listener that drops, or a stop that fails or hangs leaves plain
   * polling, bounded by the wait's own deadline and signal.
   */
  listen?: (onRelease: () => void) => Promise<() => Promise<void>>;
};

export type AdvisoryLockLinePollOptions = Omit<
  AdvisoryLockPollOptions,
  "tryLock"
> & {
  line: AdvisoryLockLine;
  /** Runs once, when the first try is refused and the waiter has joined. */
  onQueued?: () => Promise<void>;
  /**
   * Records a failure the caller never sees: a failure to leave after the
   * wait itself failed (the caller receives the wait's error), and a release
   * subscription that failed to start or to stop.
   */
  captureLineFailure: (error: unknown) => Promise<void>;
};

/**
 * `pollAdvisoryLock` from the line. The line is left on every way out, so it
 * never outlives the wait on a session its caller keeps, and a session that
 * cannot leave is retired, so it cannot keep any key either.
 *
 * - Joining failed: the session is retired and the failure to join is what
 *   the caller receives.
 * - The wait settled, leaving failed: the session is retired and the failure
 *   to leave is what the caller receives.
 * - The wait failed, leaving failed too: the caller receives the wait's own
 *   error unchanged; the failure to leave goes to `captureLineFailure`, and
 *   the session is retired.
 *
 * A line that can `listen` ends a pause the moment its holder announces a
 * release. The subscription starts once the waiter is in line and runs
 * beside the tries; its acknowledgement wakes the waiter once, so a release
 * that came between the refused first try and the LISTEN is not missed.
 */
export const pollAdvisoryLockInLine = async ({
  line,
  onQueued,
  sleep,
  captureLineFailure,
  ...poll
}: AdvisoryLockLinePollOptions): Promise<AdvisoryLockPollOutcome> => {
  // Set from inside the tries, so it is a holder, not a narrowed local.
  const state = { joined: false, settled: false };
  const release = releaseSignal();
  const subscription = lineSubscription(
    line,
    release.announce,
    captureLineFailure,
  );
  try {
    const outcome = await pollAdvisoryLock({
      ...poll,
      sleep: async (milliseconds) => {
        await release.pause(milliseconds, sleep);
      },
      tryLock: async (attempt) => {
        if (attempt > 0) {
          return await line.tryInLine();
        }
        if (await line.tryBehindLine()) {
          return true;
        }
        state.joined = await enterOrRetire(line, captureLineFailure);
        subscription.start();
        await onQueued?.();
        return false;
      },
    });
    state.settled = true;
    return outcome;
  } finally {
    // Returns at once, so nothing about the listener can delay or skip the
    // leave below.
    subscription.end();
    if (state.joined) {
      await (state.settled
        ? leaveOrRetire(line)
        : leaveAfterFailedWait(line, captureLineFailure));
    }
  }
};

/**
 * Joins the line; a failure to join retires the session, then propagates.
 * Joining takes more than one key, and a failure does not say which of them
 * the session holds, so no unlock could be sure to leave it clean. A failure
 * to retire is captured separately so it never replaces the join error.
 */
const enterOrRetire = async (
  line: AdvisoryLockLine,
  captureLineFailure: (error: unknown) => Promise<void>,
): Promise<boolean> => {
  const state = { answered: false };
  try {
    const joined = await line.enter();
    state.answered = true;
    return joined;
  } finally {
    if (!state.answered) {
      const retired = await Result.tryPromise(async () => await line.retire());
      if (retired.isErr()) {
        await captureLineFailure(retired.error.cause);
      }
    }
  }
};

/** Leaves the line; a failure to leave retires the session, then propagates. */
const leaveOrRetire = async (line: AdvisoryLockLine) => {
  const state = { left: false };
  try {
    await line.leave();
    state.left = true;
  } finally {
    if (!state.left) {
      await line.retire();
    }
  }
};

/**
 * A waiter's subscription to its line's release signal, which the wait
 * never awaits. A subscription that fails to start is captured and the
 * waiter polls; one acknowledged after the wait ended is stopped then; a stop
 * that fails is captured, one that hangs is left behind. Nothing here
 * rejects into the wait.
 */
const lineSubscription = (
  line: AdvisoryLockLine,
  onRelease: () => void,
  captureLineFailure: (error: unknown) => Promise<void>,
) => {
  const state: {
    ended: boolean;
    stop: (() => Promise<void>) | null;
    // Held only so the chain is owned; nothing waits on it.
    settling: Promise<unknown> | null;
  } = { ended: false, stop: null, settling: null };
  /**
   * Runs one subscription step off the wait. Its failure is captured; the
   * outer Result holds a capture that itself failed, so the chain never
   * rejects.
   */
  const settle = (step: () => Promise<void>) => {
    state.settling = Result.tryPromise(async () => {
      const stepped = await Result.tryPromise(step);
      if (stepped.isErr()) {
        await captureLineFailure(stepped.error.cause);
      }
    });
  };
  return {
    start: () => {
      const { listen } = line;
      if (listen === undefined || state.ended) {
        return;
      }
      settle(async () => {
        const stop = await listen(onRelease);
        if (state.ended) {
          // Acknowledged after the wait ended: stopped here, and a failed
          // stop is this step's failure.
          await stop();
          return;
        }
        state.stop = stop;
        onRelease();
      });
    },
    end: () => {
      state.ended = true;
      const { stop } = state;
      state.stop = null;
      if (stop !== null) {
        settle(stop);
      }
    },
  };
};

/**
 * A pause that ends early on a release. An announcement during a try is kept,
 * so the next pause is skipped rather than slept out.
 */
const releaseSignal = () => {
  const state: { pending: boolean; wake: (() => void) | null } = {
    pending: false,
    wake: null,
  };
  return {
    announce: () => {
      state.pending = true;
      state.wake?.();
    },
    pause: async (
      milliseconds: number,
      sleep: (ms: number) => Promise<void>,
    ) => {
      if (state.pending) {
        state.pending = false;
        return;
      }
      const released = new Promise<null>((resolve) => {
        state.wake = () => {
          resolve(null);
        };
      });
      const sleeping = sleep(milliseconds);
      // The sleep's settling is observed either way; on a release it runs
      // out unawaited, and an abort it ends with is seen by the next pause.
      const slept = await Promise.race([
        Result.tryPromise(async () => {
          await sleeping;
        }),
        released,
      ]);
      state.wake = null;
      state.pending = false;
      if (slept !== null) {
        // Settles as the sleep did: an abort still ends the wait.
        await sleeping;
      }
    },
  };
};

/**
 * Leaves the line after the wait itself failed. The wait's own error is
 * already on its way to the caller, so a failure to leave is captured and
 * the session retired instead of raising it over that error.
 */
const leaveAfterFailedWait = async (
  line: AdvisoryLockLine,
  captureLineFailure: (error: unknown) => Promise<void>,
) => {
  const left = await Result.tryPromise(async () => {
    await line.leave();
  });
  if (left.isErr()) {
    try {
      await captureLineFailure(left.error.cause);
    } finally {
      await line.retire();
    }
  }
};
