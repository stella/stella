import { sleep } from "@stll/concurrency/sleep";
import { Temporal } from "@stll/time";

/**
 * How long one denial answer may stand, from the start of the query behind it.
 *
 * Seconds, not minutes: "not refused" is a negative answer, so an erasure that
 * commits after the query is not in it. Within one request that is the window
 * every read has anyway. Across a holder that outlives a request (a batch, a
 * replay, a report that reads payloads for minutes) it is not: an erasure
 * ordered at the first minute would keep being served until the holder
 * finished. Past this age the table is asked again.
 */
export const CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS = 5000;

/**
 * Which of the asked locations a reader must refuse. The answer carries the
 * start of its query with it, so whoever hands it on, however often, cannot
 * make it younger. An answer without one is taken to be as old as the call
 * that got it.
 */
export type CorpusTombstoneAnswer = ReadonlySet<string> & {
  readonly askedAtMs?: number;
};

export type EpochClock = () => number;

export const epochClock: EpochClock = () =>
  Temporal.Now.instant().epochMilliseconds;

class DatedTombstoneAnswer extends Set<string> {
  readonly askedAtMs: number;

  constructor(denied: Iterable<string>, askedAtMs: number) {
    super(denied);
    this.askedAtMs = askedAtMs;
  }
}

export const tombstoneAnswer = (
  denied: Iterable<string>,
  askedAtMs: number,
): CorpusTombstoneAnswer & { readonly askedAtMs: number } =>
  new DatedTombstoneAnswer(denied, askedAtMs);

/** What a reader of answers measures and waits by. */
export type AnswerTiming = {
  now: EpochClock;
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<unknown>;
};

export const answerTiming: AnswerTiming = {
  now: epochClock,
  sleep: async (milliseconds, signal) =>
    await sleep(milliseconds, signal === undefined ? {} : { signal }),
};

type AnswerAge = { askedAtMs: number; nowMs: number; maxAgeMs: number };

/** A clock that went back cannot tell the age, so the answer counts as old. */
const isWithin = ({ askedAtMs, nowMs, maxAgeMs }: AnswerAge): boolean =>
  nowMs >= askedAtMs && nowMs - askedAtMs < maxAgeMs;

/**
 * How long a reader hands on an answer it holds: a little less than the answer
 * stands, so that it still does when the payload read looks at it.
 */
const REUSE_MARGIN_MS = 500;

export const heldAnswerMayBeReused = (
  askedAtMs: number,
  nowMs: number,
  maxAgeMs = CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS - REUSE_MARGIN_MS,
): boolean => isWithin({ askedAtMs, nowMs, maxAgeMs });

type ReadAnswer = {
  askedAtMs: number;
  /** When the payload read asked its reader. */
  readAskedAtMs: number;
  nowMs: number;
};

/**
 * Whether a payload may be read on this answer. One whose query started for
 * this very read stands, however long the query took: a slow database delays
 * the read and does not refuse it. One that was handed on must not be too old.
 */
export const answerStandsForRead = ({
  askedAtMs,
  readAskedAtMs,
  nowMs,
}: ReadAnswer): boolean =>
  askedAtMs >= readAskedAtMs ||
  isWithin({
    askedAtMs,
    nowMs,
    maxAgeMs: CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS,
  });
