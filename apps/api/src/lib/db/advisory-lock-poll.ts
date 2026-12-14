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

/** The base pause between two tries; each pause is jittered around it. */
export const ADVISORY_LOCK_POLL_INTERVAL_MS = 1000;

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
