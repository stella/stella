/**
 * Process-local single-flight and short-TTL cache for public corpus searches.
 *
 * A burst of agents repeating a search, or one agent firing the same phrasing
 * from several calls, should cost the engine one read. Identical searches in
 * flight together share that read; a search repeated moments later is answered
 * from what the last one found.
 *
 * Safe to share because the corpus is public: the key is the normalized
 * request and the serving generation, and nothing about the caller reaches a
 * search answer (see `caseLawSearchCoalescingKey`). A caller's own limits are
 * in the key as the values they resolve to, not as the caller's identity.
 *
 * The cache holds complete answers only: an answer shaped by load (a search
 * stopped on its time budget, for instance) is shared with the callers already
 * waiting on it but never kept for the next one. Nothing here is required for
 * correctness: a cold process, an eviction or a failed flight only means the
 * engine is asked again.
 *
 * A flight belongs to no caller. It starts outside every request's context
 * (`runOutsideRequestContext`) and sets what its reads need to values of its
 * own: a public-read scope (`runSharedPublicRead`), so no caller's
 * cancellation reaches its reads and no caller's slot waits on them; a
 * latency budget that lasts as long as its latest caller's
 * (`sharedLatencyBudget`); and the patient counts of every caller waiting on
 * it (`sharedPatientCorpusReads`), so each one learns what the reads met in
 * the engine queue while it waited. It is cancelled only once every caller
 * waiting on it has left. Each caller leaves on its own cancellation or its
 * own deadline, whichever comes first, and is answered then. A caller whose
 * time outlasted the flight's when it joined, and that the flight failed on
 * its budget, asks again with the time it has left.
 */

import { panic, Result, TaggedError } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";

import { runOutsideRequestContext } from "@/api/lib/async-context/context-stores";
import {
  findRequestBudgetExpiry,
  remainingRequestBudgetMs,
  requestBudgetExpiry,
  sharedLatencyBudget,
} from "@/api/lib/load/request-latency-budget";

import { sharedPatientCorpusReads } from "./corpus-index-admission";
import {
  combinedPublicReadSignal,
  getPublicReadSignal,
  getPublicReadStatementTimeoutMs,
  runSharedPublicRead,
} from "./public-read-timeout-context";

type PublicSearchCoalescerLimits = {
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

type Flight<T> = {
  /** The answer and whether it was kept; rejects with the flight's failure. */
  settled: PromiseWithResolvers<{ answer: T; shareable: boolean }>;
  controller: AbortController;
  /** Callers still waiting; the engine read is dropped only when none are. */
  waiters: number;
  budget: ReturnType<typeof sharedLatencyBudget>;
  reads: ReturnType<typeof sharedPatientCorpusReads>;
};

/** A caller's place in a flight, from joining it until it is answered. */
type FlightSeat = {
  /** `extended` when the flight would have ended before this caller. */
  extent: "extended" | "within";
  /** Stops counting the flight's reads in the caller's own counts. */
  stopCounting: (atMs: number) => void;
};

const newFlight = <T>(): Flight<T> => ({
  settled: Promise.withResolvers(),
  controller: new AbortController(),
  waiters: 0,
  budget: sharedLatencyBudget(),
  reads: sharedPatientCorpusReads(),
});

/** Seat the current caller in `flight`, in the caller's own context. */
const joinFlight = <T>(flight: Flight<T>): FlightSeat => {
  flight.waiters += 1;
  return {
    extent: flight.budget.addCaller(),
    stopCounting: flight.reads.addCaller(performance.now()),
  };
};

const BYTES_PER_CODE_UNIT = 2;

/** Run `run` after `delayMs`; the function returned cancels it. */
type Schedule = (run: () => void, delayMs: number) => () => void;

const scheduleTimer: Schedule = (run, delayMs) => {
  const timer = setTimeout(run, delayMs);
  return () => {
    clearTimeout(timer);
  };
};

class SharedSearchDeadlineError extends TaggedError(
  "SharedSearchDeadlineError",
)<{ message: string }> {}

/** The caller's own budget expiry, read in its request's scope. */
const deadlineExpiry = () =>
  requestBudgetExpiry(
    new SharedSearchDeadlineError({
      message: "The request's deadline passed while it waited on a search",
    }),
    { clampedTimeout: true },
  ) ?? panic("A shared search deadline fired outside its request");

type PublicSearchCoalescerOptions = {
  limits: PublicSearchCoalescerLimits;
  /** Epoch milliseconds; injected so expiry is testable without waiting. */
  now: () => number;
  /** The timer each caller's deadline runs on; injected for tests. */
  schedule?: Schedule;
};

type CoalescedSearchOptions<T> = {
  key: string;
  /**
   * A cancellation of the caller's besides its public-read scope's, which
   * the caller always leaves on. Leaving never cancels the flight for others.
   */
  signal?: AbortSignal | undefined;
  /** Whether this answer may be kept: complete, not shaped by load. */
  cacheable: (answer: T) => boolean;
  /**
   * The engine read, given the flight's own cancellation, which its scope's
   * reads also carry: aborted once every caller waiting on it has left.
   */
  run: (signal: AbortSignal) => Promise<T>;
};

/** When a caller leaves a flight it has not had its answer from. */
type FlightExit = {
  seat: FlightSeat;
  signal: AbortSignal | undefined;
  /** What is left of the caller's request; none outside a request scope. */
  leftMs: number | undefined;
};

export const createPublicSearchCoalescer = <T>({
  limits,
  now,
  schedule = scheduleTimer,
}: PublicSearchCoalescerOptions) => {
  // Map order is recency order: a hit re-inserts, eviction takes the first.
  const entries = new Map<string, StoredAnswer<T>>();
  const flights = new Map<string, Flight<T>>();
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

  const forgetFlight = (key: string, flight: Flight<T>): void => {
    // A newer flight may hold the key by now; it is not this one's to drop.
    if (flights.get(key) === flight) {
      flights.delete(key);
    }
  };

  const openFlight = (key: string): Flight<T> => {
    const flight = newFlight<T>();
    flights.set(key, flight);
    return flight;
  };

  /** Start a flight its first caller has joined, outside every request. */
  const launchFlight = (
    key: string,
    flight: Flight<T>,
    { cacheable, run }: Pick<CoalescedSearchOptions<T>, "cacheable" | "run">,
  ): void => {
    // A statement budget is a tool's, not a deadline: read as a value.
    const budgetMs = getPublicReadStatementTimeoutMs();
    const answered = runOutsideRequestContext(
      async () =>
        await flight.budget.run(
          async () =>
            await flight.reads.run(
              async () =>
                await runSharedPublicRead(
                  { budgetMs, signal: flight.controller.signal },
                  run,
                ),
            ),
        ),
    );
    flight.settled.resolve(
      answered
        .then((answer) => {
          const shareable = cacheable(answer);
          if (shareable) {
            store(key, answer);
          }
          return { answer, shareable };
        })
        .finally(() => {
          forgetFlight(key, flight);
        }),
    );
  };

  /** A caller leaves before the answer; the last one to leave cancels it. */
  const leave = (key: string, flight: Flight<T>, reason: unknown): void => {
    flight.waiters -= 1;
    if (flight.waiters > 0) {
      return;
    }
    // Nobody is left to answer: the next caller starts a flight of its own.
    forgetFlight(key, flight);
    flight.controller.abort(reason);
  };

  /**
   * Wait for the flight, or leave it on the caller's cancellation or at its
   * deadline. Leaving never cancels the read while another caller still
   * waits on it.
   */
  const waitOnFlight = async (
    key: string,
    flight: Flight<T>,
    { seat, signal, leftMs }: FlightExit,
  ): Promise<{ answer: T; shareable: boolean }> => {
    const left = Promise.withResolvers<never>();
    // Counted out once, whether it left or was answered.
    const presence = { counted: true };
    const leaveWith = (reason: unknown) => {
      if (!presence.counted) {
        return;
      }
      presence.counted = false;
      leave(key, flight, reason);
      left.reject(reason);
    };
    const onAbort = () => {
      leaveWith(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cancelDeadline =
      leftMs === undefined
        ? () => undefined
        : schedule(
            // In the caller's own scope: the expiry is its request's.
            AsyncLocalStorage.bind(() => {
              leaveWith(deadlineExpiry());
            }),
            leftMs,
          );
    try {
      return await Promise.race([flight.settled.promise, left.promise]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      cancelDeadline();
      seat.stopCounting(performance.now());
      if (presence.counted) {
        presence.counted = false;
        flight.waiters -= 1;
      }
    }
  };

  const search = async ({
    key,
    signal,
    cacheable,
    run,
  }: CoalescedSearchOptions<T>): Promise<T> => {
    const exitSignal = combinedPublicReadSignal(signal, getPublicReadSignal());
    // Checked in the same turn as each answer, so no answer, kept or shared,
    // reaches a caller that has already left or run out of time.
    const stillWaiting = (): boolean => {
      exitSignal?.throwIfAborted();
      return remainingRequestBudgetMs() !== 0;
    };
    const ask = async (): Promise<T> => {
      if (!stillWaiting()) {
        return await Promise.reject(deadlineExpiry());
      }
      const stored = lookup(key);
      if (stored !== undefined) {
        return structuredClone(stored);
      }
      const running = flights.get(key);
      const flight = running ?? openFlight(key);
      const seat = joinFlight(flight);
      if (running === undefined) {
        launchFlight(key, flight, { cacheable, run });
      }
      const waiting = waitOnFlight(key, flight, {
        seat,
        signal: exitSignal,
        leftMs: remainingRequestBudgetMs(),
      });
      const outcome = await Result.tryPromise({
        try: async () => await waiting,
        catch: (error: unknown) => error,
      });
      // A caller that left is answered here, so a failure past it is the
      // flight's.
      if (!stillWaiting()) {
        return await Promise.reject(deadlineExpiry());
      }
      if (Result.isError(outcome)) {
        // Its reads were bounded before this caller's time was counted in.
        const outlasted =
          running !== undefined &&
          seat.extent === "extended" &&
          findRequestBudgetExpiry(outcome.error) !== undefined;
        // Otherwise the flight's own failure, as it rejected.
        return outlasted ? await ask() : (await waiting).answer;
      }
      const { answer, shareable } = outcome.value;
      // A kept answer stays private to the cache: no caller may mutate what
      // the next one is served. Anything else is one answer to one flight.
      return shareable ? structuredClone(answer) : answer;
    };
    return await ask();
  };

  /** Drops every kept answer; a search in flight still settles its callers. */
  const clear = (): void => {
    for (const key of [...entries.keys()]) {
      forget(key);
    }
  };

  return { search, clear };
};
