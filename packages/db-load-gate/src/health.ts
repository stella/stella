import { panic, Result } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { Temporal } from "@stll/time";

// JSON so that tooling outside TypeScript (the journey canary) reads the same windows.
import defaultBusyWindows from "./default-busy-windows.json" with { type: "json" };
import { nextBackoff } from "./work-outcome";

export type VerdictKind = "normal" | "degraded" | "stop" | "unknown";
export type HealthSignalKind = VerdictKind | "not_configured";
export type WorkKind = "index_build" | "backfill_batch";
export type Signal = {
  indicator:
    | "ebs_balance"
    | "long_transaction"
    | "autovacuum_on_target"
    | "busy_window"
    | "population_backlog";
  kind: HealthSignalKind;
  value: number | null;
  threshold: number | null;
  observedAt: string | null;
  reason: string;
};

/**
 * Readings are stamped by another clock (Postgres, CloudWatch), so a fresh
 * reading can look slightly in the future. Tolerate small skew; reject
 * anything further ahead as a broken clock.
 */
export const MAX_CLOCK_SKEW_MS = 5000;
export const isFreshReading = (
  observedAt: string,
  now: number,
  maxStalenessMs: number,
) => {
  const age = Result.try(
    () => now - Temporal.Instant.from(observedAt).epochMilliseconds,
  );
  return (
    Result.isOk(age) &&
    Number.isFinite(age.value) &&
    age.value >= -MAX_CLOCK_SKEW_MS &&
    age.value <= maxStalenessMs
  );
};
export type Verdict = { kind: VerdictKind; signals: Signal[] };
export type BusyWindow = { start: string; end: string; timeZone: string };
export type HealthConfig = {
  startFloor: number;
  hardFloor: number;
  resumeFloor?: number;
  maxStalenessMs: number;
  readTimeoutMs: number;
  longTxMaxAgeMs: number;
  busyWindows: readonly BusyWindow[];
  targetDurationMs: number;
  batchStatementTimeoutMs: number;
  batchLockTimeoutMs: number;
  minSize: number;
  maxSize: number;
  minSleepMs: number;
  maxSleepMs: number;
  stableBatchesBeforeGrow: number;
  holdBackoffMs: number;
  holdBackoffCapMs: number;
  maxHeldMs: number;
};
/**
 * The defaults a deployment's settings start from. Every load decision takes
 * its config explicitly, so the deployment's settings, not these defaults,
 * govern each gate.
 */
export const defaultConfig = {
  startFloor: 70,
  hardFloor: 40,
  maxStalenessMs: 15 * 60_000,
  readTimeoutMs: 5000,
  longTxMaxAgeMs: 5 * 60_000,
  busyWindows: defaultBusyWindows,
  targetDurationMs: 1000,
  batchStatementTimeoutMs: 60_000,
  batchLockTimeoutMs: 1000,
  minSize: 100,
  maxSize: 10_000,
  minSleepMs: 100,
  maxSleepMs: 30_000,
  stableBatchesBeforeGrow: 3,
  holdBackoffMs: 30_000,
  holdBackoffCapMs: 30 * 60_000,
  maxHeldMs: 6 * 60 * 60_000,
} as const satisfies HealthConfig;

export const validateConfig = (config: HealthConfig) => {
  const positiveFields = [
    config.maxStalenessMs,
    config.readTimeoutMs,
    config.longTxMaxAgeMs,
    config.targetDurationMs,
    config.batchStatementTimeoutMs,
    config.batchLockTimeoutMs,
    config.holdBackoffMs,
    config.holdBackoffCapMs,
    config.maxHeldMs,
  ];
  if (positiveFields.some((value) => !Number.isFinite(value) || value <= 0)) {
    panic("Health durations must be finite and positive");
  }
  if (!(
    Number.isFinite(config.startFloor) &&
    Number.isFinite(config.hardFloor) &&
    config.hardFloor >= 0 &&
    config.startFloor <= 100 &&
    config.hardFloor <= config.startFloor
  )) {
    panic("Health floors must be ordered percentages");
  }
  if (
    config.resumeFloor !== undefined &&
    (!Number.isFinite(config.resumeFloor) ||
      config.resumeFloor < config.hardFloor ||
      config.resumeFloor > config.startFloor)
  ) {
    panic("Resume floor must lie between hard and start floors");
  }
  if (!(
    Number.isSafeInteger(config.minSize) &&
    Number.isSafeInteger(config.maxSize) &&
    config.minSize > 0 &&
    config.maxSize >= config.minSize
  )) {
    panic("Batch size bounds must be positive and ordered");
  }
  if (!(
    Number.isFinite(config.minSleepMs) &&
    Number.isFinite(config.maxSleepMs) &&
    config.minSleepMs >= 0 &&
    config.maxSleepMs >= config.minSleepMs
  )) {
    panic("Batch sleep bounds must be finite and ordered");
  }
  if (!(
    Number.isSafeInteger(config.stableBatchesBeforeGrow) &&
    config.stableBatchesBeforeGrow >= 1
  )) {
    panic("Stable batch count must be a positive integer");
  }
  if (config.holdBackoffCapMs < config.holdBackoffMs) {
    panic("Hold backoff cap must cover the initial backoff");
  }
  for (const window of config.busyWindows) {
    if (
      !/^([01]\d|2[0-3]):[0-5]\d$/u.test(window.start) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/u.test(window.end) ||
      window.start === window.end
    ) {
      panic("Busy windows require distinct valid clock times");
    }
    const timeZone = Result.try(
      () => new Intl.DateTimeFormat("en-GB", { timeZone: window.timeZone }),
    );
    if (Result.isError(timeZone)) {
      panic(`Busy windows require a valid time zone: ${window.timeZone}`);
    }
  }
};

const DAY_MINUTES = 24 * 60;

/** The longest of the windows, one past midnight included; zero without any. */
export const longestBusyWindowMs = (
  windows: HealthConfig["busyWindows"],
): number => {
  let longest = 0;
  for (const { start, end } of windows) {
    const minutes = minuteOfDay(end) - minuteOfDay(start);
    longest = Math.max(
      longest,
      (minutes > 0 ? minutes : minutes + DAY_MINUTES) * 60_000,
    );
  }
  return longest;
};

const minuteOfDay = (clockTime: string): number => {
  const [hour, minute] = clockTime.split(":").map(Number);
  return hour === undefined || minute === undefined
    ? panic(`Invalid busy window time: ${clockTime}`)
    : hour * 60 + minute;
};

const severity = {
  not_configured: 0,
  normal: 0,
  degraded: 1,
  unknown: 2,
  stop: 3,
} as const satisfies Record<HealthSignalKind, number>;

export const combine = (signals: Signal[]): Verdict => {
  let kind: VerdictKind = signals.length === 0 ? "unknown" : "normal";
  for (const signal of signals) {
    if (
      signal.kind !== "not_configured" &&
      severity[signal.kind] > severity[kind]
    ) {
      kind = signal.kind;
    }
  }
  return { kind, signals };
};

export const decideStart = (
  verdict: Verdict,
  kind: WorkKind,
  config: HealthConfig,
) => {
  validateConfig(config);
  return {
    decision:
      verdict.kind === "normal" ||
      (kind === "backfill_batch" && verdict.kind === "degraded")
        ? ("start" as const)
        : ("wait" as const),
    verdict,
    config,
    kind,
  };
};

export type BuildProgress = {
  phase: string;
  blocksDone: number;
  blocksTotal: number;
};
export const decideWhileRunning = (
  history: Signal[],
  config: HealthConfig,
  progress?: BuildProgress,
) => {
  validateConfig(config);
  const recent = history.slice(-2);
  const cancel =
    recent.length === 2 &&
    recent.every(
      (signal) =>
        signal.indicator === "ebs_balance" &&
        signal.kind !== "unknown" &&
        signal.value !== null &&
        Number.isFinite(signal.value) &&
        signal.value < config.hardFloor,
    );
  return {
    decision: cancel ? ("cancel" as const) : ("continue" as const),
    verdict: combine(recent),
    config,
    ...(progress === undefined ? {} : { progress }),
  };
};

export type BatchState = {
  size: number;
  sleepMs: number;
  smoothedDurationMs: number | null;
  stableBatches: number;
  holdCount: number;
  heldSince: number | null;
  /**
   * Why the batch is held. `statement_timeout` is a batch that timed out at
   * the minimum size, which no shrinking can fix.
   */
  holdCause: "load" | "other" | "statement_timeout" | null;
  holdUntil: number | null;
  /**
   * Statement timeouts in a row at the minimum size. Load holds between them
   * keep the count; only a completed batch clears it.
   */
  minSizeTimeouts: number;
};
type BatchOutcome = "success" | "statement_timeout";
export type NextBatchOptions = {
  state: BatchState;
  verdict: Verdict;
  lastDurationMs: number | null;
  config: HealthConfig;
  clock: () => number;
};

/**
 * Holds a batch that timed out at the minimum size may take before the
 * governor stops it at the next timeout. With the default backoff the holds
 * wait 30 s, 1, 2, 4 and 8 minutes, so a query no batch size fits stops
 * after six timed-out statements and about 16 minutes of holds, instead of
 * retrying at full load.
 */
export const STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP = 5;

export const initialBatchState = (
  config: HealthConfig = defaultConfig,
): BatchState => ({
  size: config.minSize,
  sleepMs: config.minSleepMs,
  smoothedDurationMs: null,
  stableBatches: 0,
  holdCount: 0,
  heldSince: null,
  holdCause: null,
  holdUntil: null,
  minSizeTimeouts: 0,
});

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const isLowEbsSignal = (signal: Signal, hardFloor: number) =>
  signal.indicator === "ebs_balance" &&
  signal.kind === "stop" &&
  signal.value !== null &&
  Number.isFinite(signal.value) &&
  signal.value < hardFloor;

type ResumeCheckOptions = Pick<NextBatchOptions, "state" | "verdict"> & {
  config: HealthConfig;
  now: number;
};

const isAwaitingLoadResume = ({
  state,
  verdict,
  config,
  now,
}: ResumeCheckOptions) => {
  const resumeFloor = config.resumeFloor;
  return (
    state.heldSince !== null &&
    state.holdCause === "load" &&
    resumeFloor !== undefined &&
    !verdict.signals.some(
      (signal) =>
        signal.indicator === "ebs_balance" && signal.kind === "not_configured",
    ) &&
    !verdict.signals.some((signal) => {
      if (
        signal.indicator !== "ebs_balance" ||
        (signal.kind !== "normal" && signal.kind !== "degraded") ||
        signal.value === null ||
        !Number.isFinite(signal.value) ||
        signal.value < resumeFloor ||
        signal.observedAt === null
      ) {
        return false;
      }
      return isFreshReading(signal.observedAt, now, config.maxStalenessMs);
    })
  );
};

/** The next batch after one that completed, or the first one. */
export const nextBatch = (options: NextBatchOptions) =>
  planBatch(options, "success");

export type StatementTimeoutOptions = Omit<
  NextBatchOptions,
  "lastDurationMs" | "state"
> & {
  /**
   * The state the timed-out batch was admitted from: the last state that
   * lasted, never the admission's own, which clears the count.
   */
  admittedFrom: BatchState;
  /** The size the timed-out batch ran at, which the admission may have cut. */
  ranSize: number;
};

/**
 * The next step after a batch that hit its statement timeout. A batch larger
 * than the minimum shrinks and runs; one at the minimum size holds with a
 * growing backoff, at least as long as the verdict's own hold, and once it
 * has timed out `STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP` times in a row past
 * those holds, the governor stops it and quarantines it for the backoff cap:
 * retrying the same statement cannot finish.
 */
export const afterStatementTimeout = ({
  admittedFrom,
  ranSize,
  ...options
}: StatementTimeoutOptions) => {
  // A failed batch leaves the state it was admitted from, at the size it
  // ran: a load hold it came out of still asks for a fresh reading, and a
  // smallest batch's own hold below is never shorter than that.
  const state: BatchState = { ...admittedFrom, size: ranSize };
  const planned = planBatch(
    { ...options, state, lastDurationMs: null },
    "statement_timeout",
  );
  const { config, verdict } = options;
  // A larger batch can still shrink.
  if (state.size > config.minSize) {
    return planned;
  }
  const now = options.clock();
  const failure = nextBackoff({
    reason: "statement_timeout",
    failuresBefore: state.minSizeTimeouts,
    baseMs: config.holdBackoffMs,
    capMs: config.holdBackoffCapMs,
    backoffsBeforeQuarantine: STATEMENT_TIMEOUT_HOLDS_BEFORE_STOP,
    quarantine: "timed",
    now: new Date(now),
  });
  const timeouts = failure.attempts;
  const retryAt =
    failure.retryNotBefore?.getTime() ??
    panic("A timed quarantine always has a retry time");
  if (failure.type === "quarantine") {
    // Quarantine: a durable hold of the full backoff cap. The count stays, so
    // the one batch tried after it clears everything if it completes and
    // quarantines again at once if it times out.
    const quarantined: BatchState = {
      ...state,
      stableBatches: 0,
      holdCount: state.holdCount + 1,
      heldSince: state.heldSince ?? now,
      holdCause: "statement_timeout",
      holdUntil: retryAt,
      minSizeTimeouts: timeouts,
    };
    return {
      action: "stop" as const,
      reason: "statement_timeout_at_min_size" as const,
      timeouts,
      holdUntil: retryAt,
      state: quarantined,
      verdict,
      config,
      outcome: "statement_timeout" as const,
    };
  }
  // A verdict that holds too never shortens the timeout's own backoff.
  const holdUntil = Math.max(
    retryAt,
    planned.action === "hold" ? planned.holdUntil : now,
  );
  const held: BatchState = {
    ...state,
    stableBatches: 0,
    holdCount: state.holdCount + 1,
    heldSince: state.heldSince ?? now,
    holdCause: "statement_timeout",
    holdUntil,
    minSizeTimeouts: timeouts,
  };
  return {
    action: "hold" as const,
    size: state.size,
    sleepMs: state.sleepMs,
    holdUntil,
    heldSince: held.heldSince,
    state: held,
    verdict,
    config,
    lastDurationMs: null,
    outcome: "statement_timeout" as const,
  };
};

const planBatch = (
  { state, verdict, lastDurationMs, config, clock }: NextBatchOptions,
  outcome: BatchOutcome,
) => {
  validateConfig(config);
  if (!(
    Number.isSafeInteger(state.size) &&
    state.size >= config.minSize &&
    state.size <= config.maxSize
  )) {
    panic("Batch size must be an integer within configured bounds");
  }
  const now = clock();
  const awaitingResume = isAwaitingLoadResume({ state, verdict, config, now });
  if (verdict.kind === "stop" || verdict.kind === "unknown" || awaitingResume) {
    const backoff = backoffDelay(Math.min(state.holdCount, 52), {
      baseMs: config.holdBackoffMs,
      maxMs: config.holdBackoffCapMs,
    });
    const holdUntil = now + backoff;
    const nextState: BatchState = {
      size: state.size,
      sleepMs: state.sleepMs,
      smoothedDurationMs: state.smoothedDurationMs,
      stableBatches: 0,
      holdCount: state.holdCount + 1,
      heldSince: state.heldSince ?? now,
      holdCause:
        awaitingResume ||
        verdict.signals.some((signal) =>
          isLowEbsSignal(signal, config.hardFloor),
        )
          ? "load"
          : "other",
      holdUntil,
      minSizeTimeouts: state.minSizeTimeouts,
    };
    return {
      action: "hold" as const,
      size: state.size,
      sleepMs: state.sleepMs,
      holdUntil,
      heldSince: nextState.heldSince,
      state: nextState,
      verdict,
      config,
      lastDurationMs,
      outcome,
    };
  }
  const hasDuration =
    lastDurationMs !== null &&
    Number.isFinite(lastDurationMs) &&
    lastDurationMs > 0;
  let smoothedDurationMs = state.smoothedDurationMs;
  if (hasDuration) {
    smoothedDurationMs =
      state.smoothedDurationMs === null
        ? lastDurationMs
        : 0.4 * lastDurationMs + 0.6 * state.smoothedDurationMs;
  }
  const stableBatches =
    verdict.kind === "normal" && outcome === "success" && hasDuration
      ? state.stableBatches + 1
      : 0;
  // Batch sizing after GitLab Batch::Optimizer (MIT); AIMD bounds apply to the combined step.
  // Only a new measurement resizes by duration: an admission with nothing
  // measured since the last one keeps the size its last batch earned.
  const durationRatio =
    !hasDuration || smoothedDurationMs === null
      ? 1
      : clamp(config.targetDurationMs / smoothedDurationMs, 0.5, 1.2);
  let ratio =
    durationRatio > 1 && stableBatches < config.stableBatchesBeforeGrow
      ? 1
      : durationRatio;
  if (verdict.kind === "degraded") {
    ratio = 0.5;
  }
  if (outcome === "statement_timeout") {
    ratio = verdict.kind === "degraded" ? 0.5 : 0.75;
  }
  const proportionalSize =
    ratio < 1 ? Math.ceil(state.size * ratio) : Math.floor(state.size * ratio);
  // When the decision calls for a timeout shrink or stable growth, rounding
  // must still move a small batch by at least one row within its bounds.
  let adjustedSize = proportionalSize;
  if (outcome === "statement_timeout") {
    adjustedSize = Math.min(state.size - 1, proportionalSize);
  } else if (ratio > 1) {
    adjustedSize = Math.max(state.size + 1, proportionalSize);
  }
  const size = clamp(adjustedSize, config.minSize, config.maxSize);
  const sleepMs = clamp(
    verdict.kind === "degraded" ? state.sleepMs * 2 : state.sleepMs / 2,
    config.minSleepMs,
    config.maxSleepMs,
  );
  const nextState: BatchState = {
    size,
    sleepMs,
    smoothedDurationMs,
    stableBatches,
    holdCount: 0,
    heldSince: null,
    holdCause: null,
    holdUntil: null,
    // A timeout is judged from the state its batch was admitted from, so an
    // admission may clear the count: only a completed batch's state lasts.
    minSizeTimeouts: 0,
  };
  return {
    action: "run" as const,
    size,
    sleepMs,
    state: nextState,
    verdict,
    config,
    lastDurationMs,
    outcome,
  };
};

export const isHeldTooLong = (
  state: Pick<BatchState, "heldSince">,
  now: number,
  config: HealthConfig,
) => {
  validateConfig(config);
  if (state.heldSince === null || now <= state.heldSince) {
    return false;
  }
  if (config.busyWindows.length === 0) {
    return now - state.heldSince >= config.maxHeldMs;
  }
  const windows = config.busyWindows.map(({ start, end, timeZone }) => ({
    start,
    end,
    formatter: new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }),
  }));
  let eligibleMs = 0;
  // Walk instant minutes: repeated and missing local minutes on DST days then
  // retain their actual elapsed duration, and overlapping windows count once.
  for (let cursor = state.heldSince; cursor < now;) {
    const minuteEnd = Math.min(now, (Math.floor(cursor / 60_000) + 1) * 60_000);
    const busy = windows.some(({ start, end, formatter }) => {
      const parts = formatter.formatToParts(cursor);
      const hour =
        parts.find(({ type }) => type === "hour")?.value ??
        panic("Busy-window formatter omitted the hour");
      const minute =
        parts.find(({ type }) => type === "minute")?.value ??
        panic("Busy-window formatter omitted the minute");
      const local = `${hour}:${minute}`;
      return start < end
        ? local >= start && local < end
        : local >= start || local < end;
    });
    if (!busy) {
      eligibleMs += minuteEnd - cursor;
      if (eligibleMs >= config.maxHeldMs) {
        return true;
      }
    }
    cursor = minuteEnd;
  }
  return false;
};

type BackfillHeartbeatOptions = {
  name: string;
  state: Pick<BatchState, "heldSince">;
  previousHeldSince: number | null;
  verdict: Verdict;
  now: number;
  config: HealthConfig;
};

/** Emit once per minute, including while no batch can run. */
export const backfillHeartbeat = ({
  name,
  state,
  previousHeldSince,
  verdict,
  now,
  config,
}: BackfillHeartbeatOptions) => {
  const yielded = state.heldSince !== null;
  const event = (() => {
    if (yielded && previousHeldSince === null) {
      return "backfill.yielded";
    }
    if (!yielded && previousHeldSince !== null) {
      return "backfill.resumed";
    }
    if (verdict.kind === "unknown") {
      return "backfill.signal_unknown";
    }
    return !yielded && verdict.kind === "degraded"
      ? "backfill.throttled"
      : null;
  })();
  return {
    _aws: {
      Timestamp: now,
      CloudWatchMetrics: [
        {
          Namespace: "Stella/Backfill",
          Dimensions: [["Backfill"]],
          Metrics: [{ Name: "BackfillYielded", Unit: "Count" }],
        },
      ],
    },
    Backfill: name,
    BackfillYielded: yielded ? 1 : 0,
    event,
    signalEvent: verdict.kind === "unknown" ? "backfill.signal_unknown" : null,
    band: verdict.kind,
    class: "deferrable",
    reason: verdict.signals.map(({ reason }) => reason).join("; "),
    verdict,
    heldSince: state.heldSince,
    heldTooLong: isHeldTooLong(state, now, config),
  };
};
