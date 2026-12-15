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
 * blocking form did. What polling gives up is the server's arrival order:
 * an owner that needs fairness between waiters builds it on top (the case-law
 * maintenance lane keeps a line of waiters next to its lock).
 */

import { Result, type UnhandledException } from "better-result";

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

/**
 * The line of waiters beside one lock: a waiter refused at its first try
 * holds a second key shared while it polls, and a first try is refused while
 * another session holds that key, so a holder that comes straight back never
 * overtakes a waiter already in line.
 */
export type AdvisoryLockLine = {
  /** The first try: refused while another session is in line. */
  tryBehindLine: () => Promise<boolean>;
  /** Every later try, made from the line. */
  tryInLine: () => Promise<boolean>;
  /** Joins the line; true once this session holds the line key. */
  enter: () => Promise<boolean>;
  /** Leaves the line this session joined. */
  leave: () => Promise<void>;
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
};

/**
 * `pollAdvisoryLock` from the line. The line is left on every way out, so it
 * never outlives the wait on a session its caller keeps. When the wait itself
 * failed, a failure to leave is not raised over that error: the caller
 * receives the wait's error, and the session that holds the line is the one
 * its owner now ends.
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
  ...poll
}: AdvisoryLockLinePollOptions): Promise<AdvisoryLockPollOutcome> => {
  // Set from inside the tries, so it is a holder, not a narrowed local.
  const state = { joined: false, settled: false };
  const release = releaseSignal();
  const subscription = lineSubscription(line, release.announce);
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
        state.joined = await line.enter();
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
      await (state.settled ? line.leave() : leaveAfterFailedWait(line));
    }
  }
};

/**
 * A waiter's subscription to its line's release signal, which the wait
 * never awaits. A subscription that fails is dropped and the waiter polls; one
 * acknowledged after the wait ended is stopped then; a stop that fails or
 * hangs is dropped. None of these rejects: each step is a Result.
 */
const lineSubscription = (line: AdvisoryLockLine, onRelease: () => void) => {
  const state: {
    ended: boolean;
    stop: (() => Promise<void>) | null;
    // Held only so the chain is owned; it never rejects and nothing waits on it.
    settling: Promise<unknown> | null;
  } = { ended: false, stop: null, settling: null };
  return {
    start: () => {
      const { listen } = line;
      if (listen === undefined || state.ended) {
        return;
      }
      // A failed connect or LISTEN ends here as an Err, and the waiter polls.
      state.settling = Result.tryPromise(async () => {
        const stop = await listen(onRelease);
        if (state.ended) {
          await Result.tryPromise(stop);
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
        state.settling = Result.tryPromise(stop);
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
 * already on its way to the caller, so a failure to leave stays a value
 * here instead of replacing it: the session that holds the line is the one
 * its owner now ends, and Postgres drops the line key with it.
 */
const leaveAfterFailedWait = async (
  line: AdvisoryLockLine,
): Promise<Result<void, UnhandledException>> =>
  await Result.tryPromise(async () => {
    await line.leave();
  });
