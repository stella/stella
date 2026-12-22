/**
 * Process-local short-TTL cache of public corpus search answers.
 *
 * A search repeated moments later, by the same agent or another, is answered
 * from what the last one found instead of reading the engine again. Every
 * search that finds nothing kept runs on its own, under its caller's own
 * deadline and cancellation; the engine's admission slots bound how many run
 * at once.
 *
 * Safe to share because the corpus is public: the key is the normalized
 * request and the serving generation, and nothing about the caller reaches a
 * search answer (see `caseLawSearchCoalescingKey`). A caller's own limits are
 * in the key as the values they resolve to, not as the caller's identity.
 *
 * The cache holds complete answers only: an answer shaped by load (a search
 * stopped on its time budget, for instance) is answered to its own caller and
 * never kept for the next one. Nothing here is required for correctness: a
 * cold process or an eviction only means the engine is asked again.
 */

import { panic, TaggedError } from "better-result";

import {
  remainingRequestBudgetMs,
  requestBudgetExpiry,
} from "@/api/lib/load/request-latency-budget";

import {
  combinedPublicReadSignal,
  getPublicReadSignal,
} from "./public-read-timeout-context";

type PublicSearchAnswerLimits = {
  maxEntries: number;
  /** Approximate retained bytes: the UTF-16 size of each stored answer's JSON. */
  maxBytes: number;
  ttlMs: number;
};

type StoredAnswer<T> = {
  answer: T;
  bytes: number;
  expiresAt: number;
};

const BYTES_PER_CODE_UNIT = 2;

class KeptAnswerDeadlineError extends TaggedError("KeptAnswerDeadlineError")<{
  message: string;
}> {}

/** The caller's own budget expiry, read in its request's scope. */
const deadlineExpiry = () =>
  requestBudgetExpiry(
    new KeptAnswerDeadlineError({
      message: "The request's deadline passed before its search was answered",
    }),
    { clampedTimeout: true },
  ) ?? panic("A search deadline passed outside its request");

type PublicSearchAnswersOptions = {
  limits: PublicSearchAnswerLimits;
  /** Epoch milliseconds; injected so expiry is testable without waiting. */
  now: () => number;
};

type CachedSearchOptions<T> = {
  key: string;
  /**
   * A cancellation of the caller's besides its public-read scope's. A caller
   * that has left, or whose deadline has passed, is answered nothing kept.
   */
  signal?: AbortSignal | undefined;
  /** Whether this answer may be kept: complete, not shaped by load. */
  cacheable: (answer: T) => boolean;
  /** The caller's own search, run when nothing is kept for the key. */
  run: () => Promise<T>;
};

export const createPublicSearchAnswers = <T>({
  limits,
  now,
}: PublicSearchAnswersOptions) => {
  // Map order is recency order: a hit re-inserts, eviction takes the first.
  const entries = new Map<string, StoredAnswer<T>>();
  let storedBytes = 0;

  const forget = (key: string): void => {
    const entry = entries.get(key);
    if (entry === undefined) {
      return;
    }
    entries.delete(key);
    storedBytes -= entry.bytes;
  };

  const lookup = (key: string): T | undefined => {
    const entry = entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAt <= now()) {
      forget(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry.answer;
  };

  const store = (key: string, answer: T): void => {
    const bytes =
      (key.length + JSON.stringify(answer).length) * BYTES_PER_CODE_UNIT;
    forget(key);
    if (bytes > limits.maxBytes) {
      return;
    }
    entries.set(key, { answer, bytes, expiresAt: now() + limits.ttlMs });
    storedBytes += bytes;
    while (entries.size > limits.maxEntries || storedBytes > limits.maxBytes) {
      const oldest = entries.keys().next();
      if (oldest.done) {
        return;
      }
      forget(oldest.value);
    }
  };

  const search = async ({
    key,
    signal,
    cacheable,
    run,
  }: CachedSearchOptions<T>): Promise<T> => {
    const exitSignal = combinedPublicReadSignal(signal, getPublicReadSignal());
    // Read in the same turn as the answer it guards, so nothing kept reaches
    // a caller that has left or run out of time, however long the copy took.
    const stillWaiting = (): boolean => {
      exitSignal?.throwIfAborted();
      return remainingRequestBudgetMs() !== 0;
    };
    if (!stillWaiting()) {
      return await Promise.reject(deadlineExpiry());
    }
    const stored = lookup(key);
    if (stored !== undefined) {
      // A kept answer stays private to the cache: no caller may mutate what
      // the next one is served.
      const copy = structuredClone(stored);
      return stillWaiting() ? copy : await Promise.reject(deadlineExpiry());
    }
    const answer = await run();
    if (cacheable(answer)) {
      store(key, structuredClone(answer));
    }
    return answer;
  };

  /** Drops every kept answer. */
  const clear = (): void => {
    for (const key of [...entries.keys()]) {
      forget(key);
    }
  };

  return { search, clear };
};
