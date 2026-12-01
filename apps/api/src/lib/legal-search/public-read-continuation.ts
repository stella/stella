import { panic, Result } from "better-result";

import { detached } from "@/api/lib/analytics/capture";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Overload continuation for public-law reads.
 *
 * A read that cannot answer inside its response deadline does not time out:
 * the caller gets an ordinary result saying the work is still running, and a
 * token. The work carries on detached from the request and its answer is
 * stored, so a later call on any API task collects it. An identical call
 * attaches to the same work instead of starting more.
 *
 * Ownership is a lease in the coordination store. A task that dies stops
 * renewing its lease, and the next call that finds no answer and no lease runs
 * the work again: a public read is deterministic, so running it twice costs
 * time and changes nothing. The store holds only what the request can
 * reproduce. When it is unreachable the work still runs and answers on this
 * task, and a later call on another task runs it again.
 *
 * Bounded three ways: per-caller and process-wide concurrency with bounded
 * queues, a time budget per run, and a size and TTL on what is stored. Past
 * the bounds the work is shed: the caller is told nothing started and when to
 * call again, and after repeated failures it gets a terminal outcome rather
 * than an endless promise. Nothing here reports a read as finished unless it
 * finished.
 *
 * Running out of time is not load. A run that timed out ends `timed_out` for
 * everyone waiting on it, on any task, and is never run again on their
 * behalf: rerunning the same work against a database that could not finish it
 * adds load where it hurts most. The caller told of the timeout may repeat it
 * once, as a fresh call or with its token, and that repeat is the last run
 * until the window ends: a second timeout is final for every call. Its
 * attempts keep counting towards `maxAttempts`.
 *
 * Finality needs the store: a timeout another task saw while the store was
 * unreachable is only on that task. A token that cannot read the store runs
 * nothing, but a store that drops the timeout and comes back before the next
 * token arrives lets one more run start, once per task.
 */

export type ContinuationStoreError =
  | { type: "unavailable"; cause: unknown }
  /** Refused without a command while an earlier failure keeps the store shut. */
  | { type: "breaker_open" };

type StoreResult<T> = Promise<Result<T, ContinuationStoreError>>;

export type ContinuationStore = {
  readSpec: (workId: string) => StoreResult<string | null>;
  writeSpec: (workId: string, spec: string, ttlMs: number) => StoreResult<void>;
  readFinished: (workId: string) => StoreResult<string | null>;
  /** How long the finished entry has left; null when there is none. */
  readFinishedTtl: (workId: string) => StoreResult<number | null>;
  writeFinished: (
    workId: string,
    finished: string,
    ttlMs: number,
  ) => StoreResult<void>;
  /** Write `finished` only over exactly `expected`; whether it was written. */
  replaceFinished: (
    workId: string,
    expected: string,
    finished: string,
    ttlMs: number,
  ) => StoreResult<boolean>;
  readProgress: (workId: string) => StoreResult<string | null>;
  writeProgress: (
    workId: string,
    progress: string,
    ttlMs: number,
  ) => StoreResult<void>;
  /** Whether `owner` now holds the lease; held by anyone else is `false`. */
  acquireLease: (
    workId: string,
    owner: string,
    ttlMs: number,
  ) => StoreResult<boolean>;
  /** `false` when `owner` no longer holds it. */
  renewLease: (
    workId: string,
    owner: string,
    ttlMs: number,
  ) => StoreResult<boolean>;
  releaseLease: (workId: string, owner: string) => StoreResult<void>;
  /** Count one more run of this work, returning the runs so far. */
  countAttempt: (workId: string, ttlMs: number) => StoreResult<number>;
  clearAttempts: (workId: string) => StoreResult<void>;
};

export type PublicReadContinuationLimits = {
  leaseMs: number;
  /** How long a run may take, detached from any request. */
  runBudgetMs: number;
  /** How long a spec, an answer and an attempt count live. */
  retentionMs: number;
  /** An incomplete answer serves its token, and only briefly. */
  incompleteRetentionMs: number;
  maxResultBytes: number;
  maxAttempts: number;
  perCallerConcurrency: number;
  perCallerQueue: number;
  processConcurrency: number;
  processQueue: number;
  followPollMs: number;
  minRetryAfterMs: number;
  maxRetryAfterMs: number;
};

/** How a finished run's value reads: only `complete` may serve a new call. */
export type ContinuationRunVerdict =
  | { type: "complete" }
  /** Honest but shaped by load: served to the token that asked, then dropped. */
  | { type: "incomplete" }
  /** The value says the read ran out of time: the run ends `timed_out`. */
  | { type: "timed_out" };

/** What a run's thrown failure means for the work. */
export type ContinuationFailure =
  /** Nothing could take it on: no answer, and a later call runs it again. */
  | "capacity"
  /** It ran out of time: final for this run, never rerun on its own. */
  | "timed_out"
  /** Neither: the error reaches the caller. */
  | "defect";

export type ContinuationPhase = "queued" | "running" | "not_started";

export type ContinuationOutcome<R, P> =
  | { status: "finished"; result: R }
  | {
      status: "running";
      token: string;
      retryAfterMs: number;
      phase: ContinuationPhase;
      progress: P | null;
    }
  /**
   * The run ran out of time. `open`: one repeat may run it again. `closed`:
   * nothing runs it before `retryAfterMs`, however it is asked.
   */
  | { status: "timed_out"; token: string; repeat: "open" }
  | {
      status: "timed_out";
      token: string;
      repeat: "closed";
      retryAfterMs: number;
    }
  /** Repeated runs ended without an answer; do not promise another. */
  | { status: "exhausted"; token: string }
  /** The run failed for a reason load does not explain. */
  | { status: "failed"; error: unknown };

type RunContext<P> = {
  signal: AbortSignal;
  reportProgress: (progress: P) => void;
};

export type ContinuationWork<A, R, P> = {
  workId: string;
  /** Who the work is charged to, for concurrency. */
  caller: string;
  /** The account the work belongs to; a token only resolves inside it. */
  scope: string;
  args: A;
  /** An error here is the run's own failure; `readFailure` reads it. */
  run: (args: A, context: RunContext<P>) => Promise<Result<R, unknown>>;
  readFailure: (error: unknown) => ContinuationFailure;
  judge: (result: R) => ContinuationRunVerdict;
};

type JobOutcome<R> =
  | { type: "finished"; result: R; verdict: "complete" | "incomplete" }
  | { type: "timed_out"; marker: TimeoutMarker }
  | { type: "capacity" }
  /** Another task took the work over and answers it from there. */
  | { type: "moved" }
  | { type: "failed"; error: unknown };

/** One step of the continuation, for telemetry; never read back. */
export type ContinuationStep =
  | {
      type: "answered";
      workId: string;
      via: "call" | "token";
      status: ContinuationOutcome<unknown, unknown>["status"];
      phase: ContinuationPhase | null;
      retryAfterMs: number | null;
      waitedMs: number;
    }
  | {
      type: "run_settled";
      workId: string;
      /** Which run of this work it was, counting from 1. */
      attempt: number;
      outcome:
        | Exclude<JobOutcome<unknown>["type"], "finished">
        | "complete"
        | "incomplete";
      runMs: number;
    };

type LeaseHold = {
  /** Aborts when the store confirms another task now owns this work. */
  signal: AbortSignal;
  lost: () => boolean;
  stop: () => void;
};

type Job<R, P> = {
  phase: "queued" | "running";
  /** When the run left the queue, on the continuation's clock. */
  startedAtMs: number | null;
  attempt: number;
  /** Timed-out runs of this work in the window before this one. */
  priorTimeouts: number;
  progress: P | null;
  /** A caller on this task holds a token, so the answer must be stored. */
  tokenIssued: boolean;
  lease: LeaseHold;
  settled: Promise<JobOutcome<R>>;
};

/** A run that ran out of time, as every task reads it. */
type TimeoutMarker = {
  type: "timed_out";
  /** Which run timed out: a later run's timeout is another marker. */
  run: string;
  /** Timed-out runs of this work in the window, this one included. */
  timeouts: number;
  /**
   * A caller has been told, or a later run has begun: either way a token
   * presented now asks for the repeat rather than to be told again.
   */
  delivered: boolean;
};

/** The run that timed out and the one repeat its answer documents. */
const MAX_TIMED_OUT_RUNS = 2;

type StoredFinished<R> =
  { type: "answer"; complete: boolean; result: R } | TimeoutMarker;

/** `unknown`: the store could not be read and this task holds nothing. */
type FinishedRead<R> =
  | { type: "found"; finished: StoredFinished<R> }
  | { type: "absent" }
  | { type: "unknown" };
type StoredSpec<A> = { scope: string; args: A };

type GateEntry = { caller: string; start: () => void };

/**
 * Per-caller and process-wide concurrency. A slot that frees goes to the
 * oldest waiter whose caller is under its own limit, so a caller with a long
 * queue cannot hold back one with none.
 */
const createWorkGate = (
  limits: Pick<
    PublicReadContinuationLimits,
    | "perCallerConcurrency"
    | "perCallerQueue"
    | "processConcurrency"
    | "processQueue"
  >,
) => {
  const active = new Map<string, number>();
  const queued = new Map<string, number>();
  const waiting: GateEntry[] = [];
  let totalActive = 0;

  const activeOf = (caller: string) => active.get(caller) ?? 0;
  const queuedOf = (caller: string) => queued.get(caller) ?? 0;

  const take = (caller: string) => {
    active.set(caller, activeOf(caller) + 1);
    totalActive += 1;
  };

  const drain = () => {
    while (totalActive < limits.processConcurrency) {
      const index = waiting.findIndex(
        ({ caller }) => activeOf(caller) < limits.perCallerConcurrency,
      );
      const next = index === -1 ? undefined : waiting.splice(index, 1).at(0);
      if (next === undefined) {
        return;
      }
      const remaining = queuedOf(next.caller) - 1;
      if (remaining === 0) {
        queued.delete(next.caller);
      } else {
        queued.set(next.caller, remaining);
      }
      take(next.caller);
      next.start();
    }
  };

  const release = (caller: string) => {
    const remaining = activeOf(caller) - 1;
    if (remaining === 0) {
      active.delete(caller);
    } else {
      active.set(caller, remaining);
    }
    totalActive -= 1;
    drain();
  };

  const canAdmit = (caller: string): boolean =>
    (totalActive < limits.processConcurrency &&
      activeOf(caller) < limits.perCallerConcurrency) ||
    (waiting.length < limits.processQueue &&
      queuedOf(caller) < limits.perCallerQueue);

  /** Run at once, queue, or refuse: the caller decides what a refusal means. */
  const enter = (
    caller: string,
    start: () => void,
  ): "started" | "queued" | "refused" => {
    if (
      totalActive < limits.processConcurrency &&
      activeOf(caller) < limits.perCallerConcurrency
    ) {
      take(caller);
      start();
      return "started";
    }
    if (
      waiting.length >= limits.processQueue ||
      queuedOf(caller) >= limits.perCallerQueue
    ) {
      return "refused";
    }
    waiting.push({ caller, start });
    queued.set(caller, queuedOf(caller) + 1);
    return "queued";
  };

  return {
    canAdmit,
    enter,
    release,
    backlog: () => totalActive + waiting.length,
    concurrency: limits.processConcurrency,
  };
};

/**
 * Reads what the store hands back. The store is a trust boundary of its own
 * (another release may have written it), so a value that does not parse reads
 * as absent and the work simply runs again.
 */
export type ContinuationCodec<A, R, P> = {
  args: (value: unknown) => A | null;
  result: (value: unknown) => R | null;
  progress: (value: unknown) => P | null;
};

type CreatePublicReadContinuationOptions<A, R, P> = {
  codec: ContinuationCodec<A, R, P>;
  store: ContinuationStore;
  ownerId: string;
  limits: PublicReadContinuationLimits;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The expected wait for a read slot right now, or 0 when unknown. */
  estimateQueueWaitMs?: () => number;
  /** Failures of the store itself; never surfaced to a caller. */
  onStoreError?: (operation: string, error: ContinuationStoreError) => void;
  onStep?: (step: ContinuationStep) => void;
};

type AttachOptions<A, R, P> = {
  work: ContinuationWork<A, R, P>;
  /** Set when the caller presented a token rather than a fresh call. */
  via: "call" | "token";
  responseDeadlineMs: number;
};

type ResolveTokenResult<A> =
  | { status: "resolved"; args: A }
  /** Unknown, expired, or another account's: treated alike on purpose. */
  | { status: "unknown" };

const parseJson = (raw: string): unknown =>
  Result.try(() => {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  }).unwrapOr(null);

type Reported = <T>(
  operation: string,
  result: Result<T, ContinuationStoreError>,
) => T | undefined;

const LOCAL_FINISHED_MAX = 32;
const LOCAL_ATTEMPTS_MAX = 256;

type AttemptCounter = {
  /** Count one more run of this work, returning the runs so far. */
  count: (workId: string) => Promise<number>;
  clear: (workId: string) => Promise<void>;
};

type AttemptCounterOptions = {
  store: ContinuationStore;
  limits: PublicReadContinuationLimits;
  now: () => number;
  reported: Reported;
};

/**
 * Runs per work: the store's count across tasks, plus the runs this task
 * started while the store could not count them. Neither an outage nor a
 * store that keeps blinking can stretch `maxAttempts` on a task, and a count
 * another task cleared stays cleared.
 */
const createAttemptCounter = ({
  store,
  limits,
  now,
  reported,
}: AttemptCounterOptions): AttemptCounter => {
  const local = new Map<
    string,
    { stored: number; unseen: number; expiresAtMs: number }
  >();
  return {
    count: async (workId) => {
      const counted = reported(
        "count_attempt",
        await store.countAttempt(workId, limits.retentionMs),
      );
      const entry = local.get(workId);
      const live =
        entry !== undefined && entry.expiresAtMs > now()
          ? entry
          : { stored: 0, unseen: 0, expiresAtMs: now() + limits.retentionMs };
      const next =
        counted === undefined
          ? { ...live, unseen: live.unseen + 1 }
          : { ...live, stored: counted };
      local.delete(workId);
      local.set(workId, next);
      if (local.size > LOCAL_ATTEMPTS_MAX) {
        const oldest = local.keys().next();
        if (!oldest.done) {
          local.delete(oldest.value);
        }
      }
      return next.stored + next.unseen;
    },
    clear: async (workId) => {
      local.delete(workId);
      reported("clear_attempts", await store.clearAttempts(workId));
    },
  };
};

/** How long a run may ignore its abort before its slot is taken back. */
const ABORT_GRACE_MS = 1000;

type FinishedAnswersOptions<R> = {
  decodeResult: (value: unknown) => R | null;
  store: ContinuationStore;
  limits: PublicReadContinuationLimits;
  now: () => number;
  reported: Reported;
  onStoreError: (operation: string, error: ContinuationStoreError) => void;
};

/** Finished answers, in the store or on this task when the store refused. */
const createFinishedAnswers = <R>({
  decodeResult,
  store,
  limits,
  now,
  reported,
  onStoreError,
}: FinishedAnswersOptions<R>) => {
  type LocalEntry = { json: string; expiresAtMs: number };
  /** Answers the store refused, so this task can still serve their token. */
  const localAnswers = new Map<string, LocalEntry>();
  /**
   * Every timeout, apart from the answers: a storm of timeouts must not evict
   * an answer that exists nowhere else.
   */
  const localTimeouts = new Map<string, LocalEntry>();

  const liveEntry = (
    map: Map<string, LocalEntry>,
    workId: string,
  ): LocalEntry | null => {
    const entry = map.get(workId);
    if (entry === undefined) {
      return null;
    }
    if (entry.expiresAtMs <= now()) {
      map.delete(workId);
      return null;
    }
    return entry;
  };

  const keepLocal = (
    map: Map<string, LocalEntry>,
    workId: string,
    entry: LocalEntry,
  ): void => {
    map.delete(workId);
    map.set(workId, entry);
    if (map.size > LOCAL_FINISHED_MAX) {
      const oldest = map.keys().next();
      if (!oldest.done) {
        map.delete(oldest.value);
      }
    }
  };

  const decodeFinished = (raw: string): StoredFinished<R> | null => {
    const parsed = parseJson(raw);
    if (!isRecord(parsed)) {
      return null;
    }
    if (parsed["type"] === "timed_out") {
      const { run, timeouts, delivered } = parsed;
      return typeof run === "string" &&
        typeof timeouts === "number" &&
        Number.isInteger(timeouts) &&
        timeouts >= 1 &&
        typeof delivered === "boolean"
        ? { type: "timed_out", run, timeouts, delivered }
        : null;
    }
    if (
      parsed["type"] !== "answer" ||
      typeof parsed["complete"] !== "boolean"
    ) {
      return null;
    }
    const result = decodeResult(parsed["result"]);
    return result === null
      ? null
      : { type: "answer", complete: parsed["complete"], result };
  };

  const readFinished = async (workId: string): Promise<FinishedRead<R>> => {
    // The store first: a local answer is only what the store refused, and a
    // newer run may have written a better one since.
    const stored = reported("read_finished", await store.readFinished(workId));
    if (stored !== undefined && stored !== null) {
      const finished = decodeFinished(stored);
      // A timeout stays on this task too, for when the store next blinks.
      if (finished?.type === "answer") {
        localAnswers.delete(workId);
        localTimeouts.delete(workId);
      }
      if (finished === null) {
        return { type: "absent" };
      }
      // A later timeout the store missed while it was down outranks it.
      const kept = liveEntry(localTimeouts, workId);
      const local = kept === null ? null : decodeFinished(kept.json);
      return finished.type === "timed_out" &&
        local?.type === "timed_out" &&
        local.timeouts > finished.timeouts
        ? { type: "found", finished: local }
        : { type: "found", finished };
    }
    // At most one of the two is held: keeping either drops the other.
    const local =
      liveEntry(localAnswers, workId) ?? liveEntry(localTimeouts, workId);
    const finished = local === null ? null : decodeFinished(local.json);
    if (finished !== null) {
      return { type: "found", finished };
    }
    return stored === undefined ? { type: "unknown" } : { type: "absent" };
  };

  const keepFinished = async (
    workId: string,
    finished: StoredFinished<R>,
  ): Promise<"kept" | "too_large"> => {
    const json = JSON.stringify(finished);
    if (Buffer.byteLength(json) > limits.maxResultBytes) {
      return "too_large";
    }
    // A timeout stays final for as long as its token resolves.
    const ttlMs =
      finished.type === "timed_out" || finished.complete
        ? limits.retentionMs
        : limits.incompleteRetentionMs;
    const written = await store.writeFinished(workId, json, ttlMs);
    if (Result.isError(written)) {
      onStoreError("write_finished", written.error);
    }
    const entry = { json, expiresAtMs: now() + ttlMs };
    // A timeout is kept here as well: running the work again because the
    // store blinked is exactly what keeping it is meant to prevent.
    if (finished.type === "timed_out") {
      localAnswers.delete(workId);
      keepLocal(localTimeouts, workId, entry);
    } else if (Result.isError(written)) {
      localTimeouts.delete(workId);
      keepLocal(localAnswers, workId, entry);
    } else {
      localAnswers.delete(workId);
      localTimeouts.delete(workId);
    }
    return "kept";
  };

  /** How long a timeout stays final, for the caller it closes the work to. */
  const timeoutLeftMs = async (workId: string): Promise<number> => {
    const stored = reported(
      "read_finished_ttl",
      await store.readFinishedTtl(workId),
    );
    if (stored !== undefined && stored !== null) {
      return stored;
    }
    const local = liveEntry(localTimeouts, workId);
    return local === null ? limits.retentionMs : local.expiresAtMs - now();
  };

  /**
   * Mark a timeout as told, only where it is still the timeout this task read:
   * a newer run's answer or timeout, written meanwhile, stays as it is. The
   * window restarts, which only keeps the marker past its token for longer.
   */
  const markDelivered = async (
    workId: string,
    marker: TimeoutMarker,
  ): Promise<void> => {
    const expected = JSON.stringify(marker);
    const json = JSON.stringify({ ...marker, delivered: true });
    reported(
      "replace_finished",
      await store.replaceFinished(workId, expected, json, limits.retentionMs),
    );
    if (liveEntry(localTimeouts, workId)?.json === expected) {
      keepLocal(localTimeouts, workId, {
        json,
        expiresAtMs: now() + limits.retentionMs,
      });
    }
  };

  return { readFinished, keepFinished, markDelivered, timeoutLeftMs };
};

/**
 * Settles once the run has ignored its abort for the grace period, so a stuck
 * promise cannot hold a slot and a lease for ever.
 */
const abandonAfterAbort = async (signal: AbortSignal) =>
  await new Promise<Result<never, "abandoned">>((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        setTimeout(() => {
          resolve(Result.err("abandoned"));
        }, ABORT_GRACE_MS).unref();
      },
      { once: true },
    );
  });

type HoldLeaseOptions = {
  workId: string;
  store: ContinuationStore;
  ownerId: string;
  limits: PublicReadContinuationLimits;
  reported: Reported;
  /** False when the store was down at the start: there is no lease to lose. */
  leased: boolean;
};

/** Keep the lease alive from admission, queue time included, until stopped. */
const holdLease = ({
  workId,
  store,
  ownerId,
  limits,
  reported,
  leased,
}: HoldLeaseOptions): LeaseHold => {
  const controller = new AbortController();
  const heartbeat = setInterval(
    () => {
      detached(async () => {
        const renewed = reported(
          "renew_lease",
          await store.renewLease(workId, ownerId, limits.leaseMs),
        );
        // `undefined` is an unreachable store, which says nothing about who
        // owns the work.
        if (renewed === false && leased) {
          controller.abort();
        }
      }, "public-read-continuation.renew-lease");
    },
    Math.max(1, Math.floor(limits.leaseMs / 3)),
  );
  heartbeat.unref();
  return {
    signal: controller.signal,
    lost: () => controller.signal.aborted,
    stop: () => {
      clearInterval(heartbeat);
    },
  };
};

type RunContinuationJobOptions<A, R, P> = {
  work: ContinuationWork<A, R, P>;
  job: Job<R, P>;
  store: ContinuationStore;
  limits: PublicReadContinuationLimits;
  now: () => number;
  reported: Reported;
  attempts: AttemptCounter;
  keepFinished: (
    workId: string,
    finished: StoredFinished<R>,
  ) => Promise<"kept" | "too_large">;
  persistProgress: (workId: string, progress: P) => void;
};

/** Run the work once under its lease and budget, and keep what it found. */
const runContinuationJob = async <A, R, P>({
  work,
  job,
  store,
  limits,
  now,
  reported,
  attempts,
  keepFinished,
  persistProgress,
}: RunContinuationJobOptions<A, R, P>): Promise<JobOutcome<R>> => {
  /** Whether anyone, on any task, was promised this work's answer. */
  const someoneHoldsToken = async (): Promise<boolean> => {
    const spec = reported("read_spec", await store.readSpec(work.workId));
    return job.tokenIssued || (spec !== undefined && spec !== null);
  };

  // Kept whether or not a token is out yet, so a token issued after this
  // moment still reads the timeout instead of running the work again. The
  // attempt count is not cleared: the repeat counts as a run like any other.
  const timedOut = async (): Promise<JobOutcome<R>> => {
    const marker: TimeoutMarker = {
      type: "timed_out",
      run: Bun.randomUUIDv7(),
      timeouts: job.priorTimeouts + 1,
      delivered: false,
    };
    await keepFinished(work.workId, marker);
    return { type: "timed_out", marker };
  };

  // Lost while queued: the task that took the lease runs it.
  if (job.lease.lost()) {
    return { type: "moved" };
  }
  job.phase = "running";
  job.startedAtMs = now();
  const controller = new AbortController();
  const budget = setTimeout(() => {
    controller.abort();
  }, limits.runBudgetMs);
  budget.unref();
  const signal = AbortSignal.any([controller.signal, job.lease.signal]);
  const reportProgress = (progress: P) => {
    job.progress = progress;
    if (job.tokenIssued) {
      persistProgress(work.workId, progress);
    }
  };
  const settled = await Promise.race([
    Result.tryPromise({
      try: async () => await work.run(work.args, { signal, reportProgress }),
      catch: (error) => error,
    }),
    abandonAfterAbort(signal),
  ]);
  const attempted = Result.isError(settled) ? settled : settled.value;
  clearTimeout(budget);
  // Another task owns this work now; what this run found must not replace it.
  if (job.lease.lost()) {
    return { type: "moved" };
  }
  if (Result.isError(attempted)) {
    const failure = work.readFailure(attempted.error);
    if (failure === "capacity") {
      return { type: "capacity" };
    }
    // The run's own budget ended it, whatever the read threw on the way out.
    return failure === "timed_out" || controller.signal.aborted
      ? await timedOut()
      : { type: "failed", error: attempted.error };
  }
  const verdict = work.judge(attempted.value);
  if (verdict.type === "timed_out") {
    return await timedOut();
  }
  // After a timeout the answer is kept even with no token out: it replaces
  // the timeout, so the count of timeouts starts again.
  const kept =
    job.priorTimeouts > 0 || (await someoneHoldsToken())
      ? await keepFinished(work.workId, {
          type: "answer",
          complete: verdict.type === "complete",
          result: attempted.value,
        })
      : "kept";
  // An answer no token can collect must keep counting, or a token holder
  // would be told "running" forever.
  if (kept === "kept") {
    await attempts.clear(work.workId);
  }
  return {
    type: "finished",
    result: attempted.value,
    verdict: verdict.type,
  };
};

type ResolveContinuationTokenOptions<A> = {
  token: string;
  scope: string;
  decodeArgs: (value: unknown) => A | null;
  store: ContinuationStore;
  reported: Reported;
};

/**
 * The arguments a token stands for, when it is one this account was issued.
 * An unreachable store reads as unknown: the caller is told to repeat the
 * call, which needs nothing from the store.
 */
const resolveContinuationToken = async <A>({
  token,
  scope,
  decodeArgs,
  store,
  reported,
}: ResolveContinuationTokenOptions<A>): Promise<ResolveTokenResult<A>> => {
  const raw = reported("read_spec", await store.readSpec(token));
  if (raw === undefined || raw === null) {
    return { status: "unknown" };
  }
  const spec = parseJson(raw);
  if (!isRecord(spec) || spec["scope"] !== scope) {
    return { status: "unknown" };
  }
  const args = decodeArgs(spec["args"]);
  return args === null ? { status: "unknown" } : { status: "resolved", args };
};

type StartContinuationJobOptions<A, R, P> = {
  work: ContinuationWork<A, R, P>;
  gate: ReturnType<typeof createWorkGate>;
  jobs: Map<string, Job<R, P>>;
  store: ContinuationStore;
  ownerId: string;
  limits: PublicReadContinuationLimits;
  reported: Reported;
  attempts: AttemptCounter;
  leased: boolean;
  priorTimeouts: number;
  runJob: (
    work: ContinuationWork<A, R, P>,
    job: Job<R, P>,
  ) => Promise<JobOutcome<R>>;
  now: () => number;
  onStep: (step: ContinuationStep) => void;
};

/**
 * Start the work under this task's lease, or say why it did not start. The
 * job's promise never rejects, so a run nobody waits for cannot surface as
 * an unhandled rejection.
 */
const startContinuationJob = async <A, R, P>({
  work,
  gate,
  jobs,
  store,
  ownerId,
  limits,
  reported,
  attempts,
  leased,
  priorTimeouts,
  runJob,
  now,
  onStep,
}: StartContinuationJobOptions<A, R, P>): Promise<
  Job<R, P> | "not_started" | "exhausted"
> => {
  const giveUp = async (
    outcome: "not_started" | "exhausted",
  ): Promise<"not_started" | "exhausted"> => {
    reported("release_lease", await store.releaseLease(work.workId, ownerId));
    return outcome;
  };
  // Before the attempt is counted: work shed for capacity never ran.
  if (!gate.canAdmit(work.caller)) {
    return await giveUp("not_started");
  }
  const attempt = await attempts.count(work.workId);
  if (attempt > limits.maxAttempts) {
    return await giveUp("exhausted");
  }
  // With the store down nothing serialised the starts above.
  const raced = jobs.get(work.workId);
  if (raced !== undefined) {
    return raced;
  }
  const lease = holdLease({
    workId: work.workId,
    store,
    ownerId,
    limits,
    reported,
    leased,
  });
  let begin: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const job: Job<R, P> = {
    phase: "queued",
    startedAtMs: null,
    attempt,
    priorTimeouts,
    progress: null,
    tokenIssued: false,
    lease,
    settled: started.then(async () => {
      const outcome = await runJob(work, job);
      onStep({
        type: "run_settled",
        workId: work.workId,
        attempt: job.attempt,
        outcome: outcome.type === "finished" ? outcome.verdict : outcome.type,
        runMs: job.startedAtMs === null ? 0 : now() - job.startedAtMs,
      });
      lease.stop();
      if (jobs.get(work.workId) === job) {
        jobs.delete(work.workId);
      }
      gate.release(work.caller);
      // Not awaited: whoever waits on this job has its answer already.
      detached(async () => {
        reported(
          "release_lease",
          await store.releaseLease(work.workId, ownerId),
        );
      }, "public-read-continuation.release-lease");
      return outcome;
    }),
  };
  const admitted = gate.enter(work.caller, begin);
  if (admitted === "refused") {
    lease.stop();
    return await giveUp("not_started");
  }
  if (admitted === "started") {
    job.phase = "running";
  }
  jobs.set(work.workId, job);
  return job;
};

/**
 * The share of a run's age a caller waits before asking again: polls thin out
 * geometrically, so a long run costs a handful of calls, not one per second.
 */
const RETRY_BACKOFF_SHARE_OF_RUN_AGE = 0.5;

type SuggestedRetryAfterOptions = {
  gate: Pick<ReturnType<typeof createWorkGate>, "backlog" | "concurrency">;
  queueWaitMs: number;
  limits: PublicReadContinuationLimits;
  /** How long a run on this task has been going; null when none is. */
  runAgeMs: number | null;
};

/**
 * When asking again is worth it: no sooner than the queue ahead allows, later
 * the longer the run has been going, and never later than the moment the run
 * budget ends the run, when its outcome is certain to be there.
 */
export const suggestedRetryAfterMs = ({
  gate,
  queueWaitMs,
  limits,
  runAgeMs,
}: SuggestedRetryAfterOptions): number => {
  const queued = Math.max(
    limits.minRetryAfterMs,
    queueWaitMs,
    (gate.backlog() / gate.concurrency) * limits.followPollMs * 4,
  );
  if (runAgeMs === null) {
    return Math.round(Math.min(limits.maxRetryAfterMs, queued));
  }
  const backedOff = Math.max(queued, runAgeMs * RETRY_BACKOFF_SHARE_OF_RUN_AGE);
  const untilBudgetEnds = Math.max(
    limits.minRetryAfterMs,
    limits.runBudgetMs - runAgeMs,
  );
  return Math.round(
    Math.min(limits.maxRetryAfterMs, backedOff, untilBudgetEnds),
  );
};

/** A stored answer, when it may serve this call: a timeout is read apart. */
const storedAnswer = <R, P>(
  finished: Extract<StoredFinished<R>, { type: "answer" }>,
  via: "call" | "token",
): ContinuationOutcome<R, P> | null =>
  finished.complete || via === "token"
    ? { status: "finished", result: finished.result }
    : null;

type RunningAnswerOptions<R, P> = {
  jobs: Map<string, Job<R, P>>;
  gate: Pick<ReturnType<typeof createWorkGate>, "backlog" | "concurrency">;
  store: ContinuationStore;
  limits: PublicReadContinuationLimits;
  now: () => number;
  reported: Reported;
  estimateQueueWaitMs: () => number;
  persistProgress: (workId: string, progress: P) => void;
};

/**
 * Tell the caller the work is still going. The spec is written here and not
 * at the start of the work, so a read that answers inside its deadline
 * leaves nothing behind in the store.
 */
const createRunningAnswer =
  <A, R, P>({
    jobs,
    gate,
    store,
    limits,
    now,
    reported,
    estimateQueueWaitMs,
    persistProgress,
  }: RunningAnswerOptions<R, P>) =>
  async (
    work: ContinuationWork<A, R, P>,
    phase: ContinuationPhase,
    progress: P | null,
  ): Promise<ContinuationOutcome<R, P>> => {
    const job = jobs.get(work.workId);
    if (job !== undefined) {
      if (!job.tokenIssued && job.progress !== null) {
        persistProgress(work.workId, job.progress);
      }
      job.tokenIssued = true;
    }
    const spec: StoredSpec<A> = { scope: work.scope, args: work.args };
    reported(
      "write_spec",
      await store.writeSpec(
        work.workId,
        JSON.stringify(spec),
        limits.retentionMs,
      ),
    );
    const startedAtMs = job?.startedAtMs ?? null;
    return {
      status: "running",
      token: work.workId,
      retryAfterMs: suggestedRetryAfterMs({
        gate,
        queueWaitMs: estimateQueueWaitMs(),
        limits,
        runAgeMs: startedAtMs === null ? null : now() - startedAtMs,
      }),
      phase,
      progress,
    };
  };

type JobAwaiterOptions<A, R, P> = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  running: ReturnType<typeof createRunningAnswer<A, R, P>>;
  timedOut: (
    work: ContinuationWork<A, R, P>,
    marker: TimeoutMarker,
  ) => Promise<ContinuationOutcome<R, P>>;
};

/** Wait for a job on this task until the deadline, and read how it ended. */
const createJobAwaiter =
  <A, R, P>({ now, sleep, running, timedOut }: JobAwaiterOptions<A, R, P>) =>
  async (
    work: ContinuationWork<A, R, P>,
    job: Job<R, P>,
    deadlineAtMs: number,
  ): Promise<ContinuationOutcome<R, P>> => {
    const remainingMs = deadlineAtMs - now();
    const settled =
      remainingMs <= 0
        ? null
        : await Promise.race([
            job.settled,
            sleep(remainingMs).then(() => null),
          ]);
    if (settled === null) {
      return await running(work, job.phase, job.progress);
    }
    switch (settled.type) {
      case "finished":
        return { status: "finished", result: settled.result };
      case "timed_out":
        return await timedOut(work, settled.marker);
      case "capacity":
        return await running(work, "not_started", job.progress);
      case "moved":
        return await running(work, "running", job.progress);
      case "failed":
        return { status: "failed", error: settled.error };
      default:
        settled satisfies never;
        return panic("Unhandled continuation job outcome");
    }
  };

type TimeoutAnswersOptions = {
  limits: PublicReadContinuationLimits;
  markDelivered: (workId: string, marker: TimeoutMarker) => Promise<void>;
  timeoutLeftMs: (workId: string) => Promise<number>;
};

/** How a timeout is told, and marked as told. */
const createTimeoutAnswers = <A, R, P>({
  limits,
  markDelivered,
  timeoutLeftMs,
}: TimeoutAnswersOptions) => {
  /** Mark a timeout as told, so the token that hears it next asks for the repeat. */
  const deliver = async (workId: string, marker: TimeoutMarker) => {
    if (!marker.delivered) {
      await markDelivered(workId, marker);
    }
  };

  /** Tell the caller a run timed out, and whether one repeat is left. */
  const timedOut = async (
    work: ContinuationWork<A, R, P>,
    marker: TimeoutMarker,
  ): Promise<ContinuationOutcome<R, P>> => {
    if (marker.timeouts >= MAX_TIMED_OUT_RUNS) {
      return {
        status: "timed_out",
        token: work.workId,
        repeat: "closed",
        retryAfterMs: Math.max(
          limits.minRetryAfterMs,
          Math.round(await timeoutLeftMs(work.workId)),
        ),
      };
    }
    await deliver(work.workId, marker);
    return { status: "timed_out", token: work.workId, repeat: "open" };
  };

  return { deliver, timedOut };
};

type FollowerOptions<A, R, P> = {
  jobs: Map<string, Job<R, P>>;
  store: ContinuationStore;
  ownerId: string;
  limits: PublicReadContinuationLimits;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  reported: Reported;
  onStoreError: (operation: string, error: ContinuationStoreError) => void;
  estimateQueueWaitMs: () => number;
  readFinished: (workId: string) => Promise<FinishedRead<R>>;
  readProgress: (workId: string) => Promise<P | null>;
  deliver: (workId: string, marker: TimeoutMarker) => Promise<void>;
  timedOut: (
    work: ContinuationWork<A, R, P>,
    marker: TimeoutMarker,
  ) => Promise<ContinuationOutcome<R, P>>;
  start: (
    work: ContinuationWork<A, R, P>,
    leased: boolean,
    priorTimeouts: number,
  ) => Promise<Job<R, P> | "not_started" | "exhausted">;
  running: ReturnType<typeof createRunningAnswer<A, R, P>>;
  awaitJob: ReturnType<typeof createJobAwaiter<A, R, P>>;
};

/** Start the work under a lease, or follow the task that holds it. */
const createFollower = <A, R, P>({
  jobs,
  store,
  ownerId,
  limits,
  now,
  sleep,
  reported,
  onStoreError,
  estimateQueueWaitMs,
  readFinished,
  readProgress,
  deliver,
  timedOut,
  start,
  running,
  awaitJob,
}: FollowerOptions<A, R, P>) => {
  /**
   * What another run left since this call looked, when it answers this call.
   * A timeout other than `seen` ended the run this call was following, so it
   * is this call's answer too; only `seen` is a reason to run again.
   */
  const settledSince = async (
    work: ContinuationWork<A, R, P>,
    via: "call" | "token",
    seen: TimeoutMarker | null,
  ): Promise<ContinuationOutcome<R, P> | null> => {
    const read = await readFinished(work.workId);
    if (read.type !== "found") {
      return null;
    }
    const { finished } = read;
    if (finished.type === "answer") {
      return storedAnswer<R, P>(finished, via);
    }
    return finished.run === seen?.run ? null : await timedOut(work, finished);
  };

  /**
   * `seen` is the timeout this call found when it arrived. A timeout that
   * appears while it follows is the end of the run it followed, so it is
   * this call's answer too; only `seen` is a reason to run again.
   */
  const startOrFollow = async (
    work: ContinuationWork<A, R, P>,
    via: "call" | "token",
    deadlineAtMs: number,
    seen: TimeoutMarker | null,
  ): Promise<ContinuationOutcome<R, P>> => {
    const { workId } = work;
    for (;;) {
      const local = jobs.get(workId);
      if (local !== undefined) {
        return await awaitJob(work, local, deadlineAtMs);
      }
      const lease = await store.acquireLease(workId, ownerId, limits.leaseMs);
      if (Result.isError(lease)) {
        onStoreError("acquire_lease", lease.error);
      }
      if (Result.isOk(lease) && lease.value) {
        // The run it followed may have ended between that read and this
        // lease: its owner writes what it found before letting the lease go.
        const settled = await settledSince(work, via, seen);
        if (settled !== null) {
          reported("release_lease", await store.releaseLease(workId, ownerId));
          return settled;
        }
      }
      if (Result.isError(lease) || lease.value) {
        // The repeat begins: a token holder of the earlier timeout now joins
        // it instead of hearing that timeout. Written before the run starts,
        // so it can never land on top of the timeout the repeat writes.
        if (seen !== null) {
          await deliver(workId, seen);
        }
        const job = await start(work, Result.isOk(lease), seen?.timeouts ?? 0);
        if (job === "exhausted") {
          return { status: "exhausted", token: workId };
        }
        if (job === "not_started") {
          return await running(work, "not_started", null);
        }
        // Deadline-aware: a queued job, or a queue that will not reach it in
        // time, is not worth holding the caller for.
        return job.phase === "queued" ||
          estimateQueueWaitMs() > deadlineAtMs - now()
          ? await running(work, job.phase, job.progress)
          : await awaitJob(work, job, deadlineAtMs);
      }
      const remainingMs = deadlineAtMs - now();
      if (remainingMs <= 0) {
        return await running(work, "running", await readProgress(workId));
      }
      await sleep(Math.min(limits.followPollMs, remainingMs));
      const settled = await settledSince(work, via, seen);
      if (settled !== null) {
        return settled;
      }
    }
  };

  return startOrFollow;
};

/**
 * Token calls this task could not place while the store was unreachable, per
 * work: when the first of an unbroken run of them came. Apart from the
 * attempts, since nothing ran, and broken as soon as the store answers for
 * the work again, so an outage that passes leaves neither a token told the
 * work is unfinished nor fewer runs for later.
 */
const createBlindPolls = ({
  limits,
  now,
}: {
  limits: PublicReadContinuationLimits;
  now: () => number;
}) => {
  const since = new Map<string, number>();
  return {
    /** How long this work's token calls have been blind, this one included. */
    blindForMs: (workId: string): number => {
      const first = since.get(workId) ?? now();
      since.delete(workId);
      since.set(workId, first);
      if (since.size > LOCAL_ATTEMPTS_MAX) {
        const oldest = since.keys().next();
        if (!oldest.done) {
          since.delete(oldest.value);
        }
      }
      return now() - first;
    },
    clear: (workId: string): void => {
      since.delete(workId);
    },
    /** Past this, any run another task had going has settled. */
    limitMs: limits.runBudgetMs + ABORT_GRACE_MS,
  };
};

/**
 * A token whose work this task knows nothing of, while the store cannot say:
 * running it could repeat a timeout another task holds, so nothing runs. It
 * is told the work is unfinished only once its calls have been blind for
 * longer than any run lasts: by then a run on another task has ended, and
 * its answer is out of reach until the store is back.
 */
const blindTokenAnswer = async <A, R, P>({
  work,
  blindPolls,
  running,
}: {
  work: ContinuationWork<A, R, P>;
  blindPolls: ReturnType<typeof createBlindPolls>;
  running: ReturnType<typeof createRunningAnswer<A, R, P>>;
}): Promise<ContinuationOutcome<R, P>> =>
  blindPolls.blindForMs(work.workId) > blindPolls.limitMs
    ? { status: "exhausted", token: work.workId }
    : await running(work, "not_started", null);

type AnswererOptions<A, R, P> = {
  jobs: Map<string, Job<R, P>>;
  blindPolls: ReturnType<typeof createBlindPolls>;
  readFinished: (workId: string) => Promise<FinishedRead<R>>;
  awaitJob: ReturnType<typeof createJobAwaiter<A, R, P>>;
  running: ReturnType<typeof createRunningAnswer<A, R, P>>;
  startOrFollow: ReturnType<typeof createFollower<A, R, P>>;
  timedOut: (
    work: ContinuationWork<A, R, P>,
    marker: TimeoutMarker,
  ) => Promise<ContinuationOutcome<R, P>>;
};

/** Answer one call: from this task's job, what is stored, or a run. */
const createAnswerer =
  <A, R, P>({
    jobs,
    blindPolls,
    readFinished,
    awaitJob,
    running,
    startOrFollow,
    timedOut,
  }: AnswererOptions<A, R, P>) =>
  async ({
    work,
    via,
    deadlineAtMs,
  }: {
    work: ContinuationWork<A, R, P>;
    via: "call" | "token";
    deadlineAtMs: number;
  }): Promise<ContinuationOutcome<R, P>> => {
    const { workId } = work;
    const local = jobs.get(workId);
    if (local !== undefined) {
      return await awaitJob(work, local, deadlineAtMs);
    }
    const read = await readFinished(workId);
    if (read.type !== "unknown") {
      blindPolls.clear(workId);
    }
    switch (read.type) {
      case "unknown":
        return via === "token"
          ? await blindTokenAnswer({ work, blindPolls, running })
          : await startOrFollow(work, via, deadlineAtMs, null);
      case "absent":
        return await startOrFollow(work, via, deadlineAtMs, null);
      case "found": {
        const { finished } = read;
        if (finished.type === "answer") {
          return (
            storedAnswer<R, P>(finished, via) ??
            (await startOrFollow(work, via, deadlineAtMs, null))
          );
        }
        // Told once, a token holder's next call is the repeat, as a fresh
        // call is; past the repeat nothing runs it.
        const final =
          finished.timeouts >= MAX_TIMED_OUT_RUNS ||
          (via === "token" && !finished.delivered);
        return final
          ? await timedOut(work, finished)
          : await startOrFollow(work, via, deadlineAtMs, finished);
      }
      default:
        read satisfies never;
        return panic("Unhandled continuation answer read");
    }
  };

export const createPublicReadContinuation = <A, R, P>({
  codec,
  store,
  ownerId,
  limits,
  now,
  sleep,
  estimateQueueWaitMs = () => 0,
  onStoreError = () => undefined,
  onStep = () => undefined,
}: CreatePublicReadContinuationOptions<A, R, P>) => {
  const jobs = new Map<string, Job<R, P>>();
  const gate = createWorkGate(limits);
  const reported = <T>(
    operation: string,
    result: Result<T, ContinuationStoreError>,
  ): T | undefined => {
    if (Result.isError(result)) {
      onStoreError(operation, result.error);
      return undefined;
    }
    return result.value;
  };

  const attempts = createAttemptCounter({ store, limits, now, reported });

  const { readFinished, keepFinished, markDelivered, timeoutLeftMs } =
    createFinishedAnswers({
      decodeResult: codec.result,
      store,
      limits,
      now,
      reported,
      onStoreError,
    });

  const persistProgress = (workId: string, progress: P): void => {
    detached(async () => {
      reported(
        "write_progress",
        await store.writeProgress(
          workId,
          JSON.stringify(progress),
          limits.retentionMs,
        ),
      );
    }, "public-read-continuation.write-progress");
  };

  const running = createRunningAnswer<A, R, P>({
    jobs,
    gate,
    store,
    limits,
    now,
    reported,
    estimateQueueWaitMs,
    persistProgress,
  });

  const runJob = async (
    work: ContinuationWork<A, R, P>,
    job: Job<R, P>,
  ): Promise<JobOutcome<R>> =>
    await runContinuationJob({
      work,
      job,
      store,
      limits,
      now,
      reported,
      attempts,
      keepFinished,
      persistProgress,
    });

  const start = async (
    work: ContinuationWork<A, R, P>,
    leased: boolean,
    priorTimeouts: number,
  ) =>
    await startContinuationJob({
      work,
      gate,
      jobs,
      store,
      ownerId,
      limits,
      reported,
      attempts,
      leased,
      priorTimeouts,
      runJob,
      now,
      onStep,
    });

  const { deliver, timedOut } = createTimeoutAnswers<A, R, P>({
    limits,
    markDelivered,
    timeoutLeftMs,
  });

  const awaitJob = createJobAwaiter<A, R, P>({
    now,
    sleep,
    running,
    timedOut,
  });

  const readProgress = async (workId: string): Promise<P | null> => {
    const stored = reported("read_progress", await store.readProgress(workId));
    return stored === undefined || stored === null
      ? null
      : codec.progress(parseJson(stored));
  };

  const startOrFollow = createFollower<A, R, P>({
    jobs,
    store,
    ownerId,
    limits,
    now,
    sleep,
    reported,
    onStoreError,
    estimateQueueWaitMs,
    readFinished,
    readProgress,
    deliver,
    timedOut,
    start,
    running,
    awaitJob,
  });

  const answer = createAnswerer<A, R, P>({
    jobs,
    blindPolls: createBlindPolls({ limits, now }),
    readFinished,
    awaitJob,
    running,
    startOrFollow,
    timedOut,
  });

  /** Join or start the work and answer within the response deadline. */
  const attach = async ({
    work,
    via,
    responseDeadlineMs,
  }: AttachOptions<A, R, P>): Promise<ContinuationOutcome<R, P>> => {
    const attachedAtMs = now();
    const outcome = await answer({
      work,
      via,
      deadlineAtMs: attachedAtMs + responseDeadlineMs,
    });
    onStep({
      type: "answered",
      workId: work.workId,
      via,
      status: outcome.status,
      phase: outcome.status === "running" ? outcome.phase : null,
      retryAfterMs: outcome.status === "running" ? outcome.retryAfterMs : null,
      waitedMs: now() - attachedAtMs,
    });
    return outcome;
  };

  const resolveToken = async (token: string, scope: string) =>
    await resolveContinuationToken({
      token,
      scope,
      decodeArgs: codec.args,
      store,
      reported,
    });

  return { attach, resolveToken };
};
