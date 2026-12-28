import { backoffDelay } from "@stll/concurrency/backoff-delay";

export const REJOIN_BASE_DELAY_MS = 1000;
export const REJOIN_MAX_DELAY_MS = 10_000;

/**
 * Keeps the joins of one room apart until a connection has synced and the
 * server holds the room's seed. A join that was granted counts like one that
 * failed: the connection it gave, or its seed, may be refused again.
 */
export const createRejoinBackoff = ({ now }: { now: () => number }) => {
  let answers = 0;
  let answeredAt = 0;

  return {
    /** How long the next join has to wait; the first one goes at once. */
    remainingMs: (): number => {
      if (answers === 0) {
        return 0;
      }
      const delayMs = backoffDelay(answers - 1, {
        baseMs: REJOIN_BASE_DELAY_MS,
        maxMs: REJOIN_MAX_DELAY_MS,
      });
      // A clock set back must not hold the room longer than the delay.
      const elapsedMs = Math.max(0, now() - answeredAt);
      return Math.max(0, delayMs - elapsedMs);
    },
    /** The server answered a join, whatever it said. */
    answered: (): void => {
      answers += 1;
      answeredAt = now();
    },
    /** The room is in use: the next rejoin starts over. */
    reset: (): void => {
      answers = 0;
    },
  };
};

export type RejoinBackoff = ReturnType<typeof createRejoinBackoff>;
