/**
 * How long a queue worker waits before its next fetch after Valkey answered
 * one of its fetch commands with an error reply: the first wait, doubled per
 * consecutive reply up to the cap. The cap bounds how long a worker stays idle
 * after the cause is fixed (a grant added, the dataset loaded).
 *
 * The worker error log reads the cap too: a worker at the cap reports one
 * error per window, and the log must still read those as one episode.
 */
export const REDIS_REPLY_BACKOFF_INITIAL_MS = 1000;
export const REDIS_REPLY_BACKOFF_MAX_MS = 60 * 1000;

export const redisReplyBackoffMs = (consecutiveReplies: number): number =>
  Math.min(
    REDIS_REPLY_BACKOFF_MAX_MS,
    REDIS_REPLY_BACKOFF_INITIAL_MS *
      2 ** Math.min(Math.max(consecutiveReplies - 1, 0), 30),
  );
