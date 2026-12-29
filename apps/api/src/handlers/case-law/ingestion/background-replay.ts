import { panic, Result } from "better-result";

import {
  type BatchState,
  type HealthConfig,
  initialBatchState,
  isHeldTooLong,
  nextBatch,
  type Verdict,
} from "@stll/db-load-gate/health";

import type { ReplayRunReport } from "@/api/handlers/case-law/ingestion/replay";
import type { SafeId } from "@/api/lib/branded-types";
import { replayHealthConfig } from "@/api/lib/case-law/replay-policy";

import type {
  FailureEvidenceDispatchStop,
  FailureEvidenceReplayOutcome,
  FailureEvidenceReplayResult,
  FailureEvidenceReservation,
} from "./failure-evidence-retry-types";
import {
  type BackgroundReplaySource,
  classifyReplayFailure,
  type ReplayFailure,
  replayFailure,
} from "./replay-failure";

export type { BackgroundReplaySource };

export type BackgroundReplayBatch = {
  id: string;
  source: BackgroundReplaySource;
  decisionId: SafeId<"caseLawDecision">;
  parserVersionFrom: number | null;
  targetParserVersion: number;
  targetSharedTextRuleEpoch: number;
  /** Captured immutable input; null is an unknown legacy reservation. */
  sourceRawS3Key: string | null;
  /** Persisted readmission epoch captured by the reservation owner. */
  claimReadmission: number;
};

export type BackgroundReplayReservation =
  | { type: "reserved"; batch: BackgroundReplayBatch }
  | { type: "reserved-evidence"; reservation: FailureEvidenceReservation }
  | { type: "advanced-rule-metadata" }
  | { type: "budget-exhausted" }
  | { type: "empty" };

/** A dry run may also find its row not yet due, or out of attempts. */
export type BackgroundReplayPreview =
  | BackgroundReplayReservation
  | { type: "waiting" }
  | { type: "preview-exhausted"; decisionId: SafeId<"caseLawDecision"> };

type BackgroundReplayCompletion = {
  report: ReplayRunReport;
  durationMs: number;
  verdict: Verdict;
  healthyEvidence?: "adjacent-row" | "none";
};

type BackgroundReplayTickStatus =
  | "empty"
  | "complete"
  | "held"
  | "killed"
  | "budget-exhausted"
  | "lease-unavailable"
  | "slot-unavailable"
  | "retryable"
  | "time-limit"
  | "row-limit"
  | "failed";

export type BackgroundReplayTickReport = {
  status: BackgroundReplayTickStatus;
  source: BackgroundReplaySource | null;
  attempted: number;
  applied: number;
  blocked: number;
  errors: number;
  failed: number;
  retryExhausted: number;
  retryTerminal: number;
  heldTooLong: boolean;
};

export type BackgroundReplayDependencies = {
  chooseSource: () => Promise<BackgroundReplaySource | null>;
  killRequested: (source: BackgroundReplaySource) => Promise<boolean>;
  acquireLease: (
    source: BackgroundReplaySource,
  ) => Promise<(() => Promise<void>) | null>;
  acquireBatchLane: (
    laneWaitMs: number,
  ) => Promise<(() => Promise<void>) | null>;
  assertBatchOwnership: (source: BackgroundReplaySource) => Promise<void>;
  acquireHeavySlot: () => Promise<(() => Promise<void>) | null>;
  loadGateState: (source: BackgroundReplaySource) => Promise<BatchState | null>;
  saveGateState: (
    source: BackgroundReplaySource,
    state: BatchState,
  ) => Promise<void>;
  gate: () => Promise<Verdict>;
  pendingBatch: (
    source: BackgroundReplaySource,
    utcDay: string,
  ) => Promise<BackgroundReplayReservation>;
  /** Atomically reserves one row and charges its UTC day's attempted budget. */
  reserveBatch: (
    source: BackgroundReplaySource,
    utcDay: string,
  ) => Promise<BackgroundReplayReservation>;
  previewBatch: (
    source: BackgroundReplaySource,
    after: SafeId<"caseLawDecision"> | null,
  ) => Promise<BackgroundReplayPreview>;
  replay: (
    batch: BackgroundReplayBatch,
    options: { apply: boolean },
  ) => Promise<ReplayRunReport>;
  replayFailureEvidence?: (
    source: BackgroundReplaySource,
    reservation: FailureEvidenceReservation,
    beforeDispatch: () => Promise<FailureEvidenceDispatchStop | null>,
  ) => Promise<FailureEvidenceReplayResult>;
  /** Receipt completion and cursor advancement share one short transaction. */
  completeBatch: (
    batch: BackgroundReplayBatch,
    completion: BackgroundReplayCompletion,
  ) => Promise<
    | "applied"
    | "blocked"
    | "unchanged"
    | "retryable"
    | "isolated"
    | "failed"
    | "retry-exhausted"
    | "retry-terminal"
  >;
  recordFailure: (
    batch: BackgroundReplayBatch,
    failure: ReplayFailure & {
      durationMs: number;
      verdict: Verdict;
      healthyEvidence: "adjacent-row" | "none";
    },
  ) => Promise<
    | "retryable"
    | "failed"
    | "applied"
    | "isolated"
    | "retry-exhausted"
    | "retry-terminal"
  >;
  pickUpBatch: (
    batch: BackgroundReplayBatch,
  ) => Promise<"ready" | "retry-exhausted" | "retry-terminal" | "waiting">;
  advancePreview: (batch: BackgroundReplayBatch) => Promise<void>;
  /** Receives the live report before any row runs, so a tick that throws
   * still accounts for the rows it committed. */
  trackReport: (report: BackgroundReplayTickReport) => void;
  metric: (report: BackgroundReplayTickReport) => void;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
};

type BackgroundReplayTickOptions = {
  dependencies: BackgroundReplayDependencies;
  maxRows: number;
  maxDurationMs: number;
  healthConfig?: HealthConfig;
  signal?: AbortSignal;
};

type ReplayStop = "killed" | "time-limit";

type AdmitReplayBatchOptions = {
  source: BackgroundReplaySource;
  dependencies: BackgroundReplayDependencies;
  after: SafeId<"caseLawDecision"> | null;
  stopRequested: () => Promise<ReplayStop | null>;
};

type ReplayAdmission =
  | Exclude<BackgroundReplayPreview, { type: "waiting" }>
  | {
      type: "stopped";
      status: ReplayStop | "retryable";
    };

/** Resume durable work before inspecting current parser lag or reserving new work. */
const admitReplayBatch = async ({
  source,
  dependencies,
  after,
  stopRequested,
}: AdmitReplayBatchOptions): Promise<ReplayAdmission> => {
  if (source.mode === "dry-run") {
    const preview = await dependencies.previewBatch(source, after);
    return preview.type === "waiting"
      ? { type: "stopped", status: "retryable" }
      : preview;
  }
  const utcDay = new Date(dependencies.now()).toISOString().slice(0, 10);
  const pending = await dependencies.pendingBatch(source, utcDay);
  const stopped = await stopRequested();
  if (stopped !== null) {
    return { type: "stopped", status: stopped };
  }
  switch (pending.type) {
    case "reserved":
    case "reserved-evidence":
    case "advanced-rule-metadata":
    case "budget-exhausted":
      return pending;
    case "empty":
      return await dependencies.reserveBatch(source, utcDay);
    default:
      pending satisfies never;
      return panic("Unhandled replay reservation");
  }
};

type ReplayLoopOptions = {
  dependencies: BackgroundReplayDependencies;
  source: BackgroundReplaySource;
  report: BackgroundReplayTickReport;
  finish: (status: BackgroundReplayTickStatus) => BackgroundReplayTickReport;
  start: number;
  rowLimit: number;
  maxRows: number;
  maxDurationMs: number;
  healthConfig: HealthConfig;
  signal: AbortSignal | undefined;
};

type LoadReplayGateOptions = {
  dependencies: BackgroundReplayDependencies;
  source: BackgroundReplaySource;
  config: HealthConfig;
};

const loadReplayGate = async ({
  dependencies,
  source,
  config,
}: LoadReplayGateOptions) => {
  if (source.mode === "dry-run") {
    return initialBatchState(config);
  }
  return (
    (await dependencies.loadGateState(source)) ?? initialBatchState(config)
  );
};

type RunReplayBatchOptions = {
  dependencies: BackgroundReplayDependencies;
  source: BackgroundReplaySource;
  batch: BackgroundReplayBatch;
  report: BackgroundReplayTickReport;
  verdict: Verdict;
  signal: AbortSignal | undefined;
};

type ReplayFailureStopOptions = {
  mode: BackgroundReplaySource["mode"];
  code: ReplayFailure["code"];
  scope: ReplayFailure["scope"];
};
const replayFailureStop = ({ mode, code, scope }: ReplayFailureStopOptions) => {
  if (scope === "systemic") {
    return code === "tick-deadline" ? "time-limit" : "failed";
  }
  return mode === "dry-run" ? "retryable" : null;
};

const countFailedOutcome = (
  outcome: Awaited<ReturnType<BackgroundReplayDependencies["completeBatch"]>>,
  report: BackgroundReplayTickReport,
) => {
  const failed =
    outcome === "failed" ||
    outcome === "retry-exhausted" ||
    outcome === "retry-terminal";
  report.failed += Number(failed);
  report.retryExhausted += Number(outcome === "retry-exhausted");
  report.retryTerminal += Number(outcome === "retry-terminal");
  return failed;
};

type SettleReplayFailureOptions = Omit<RunReplayBatchOptions, "signal"> & {
  failure: ReplayFailure;
  durationMs: number;
};

/** Records a batch failure and says whether the tick stops on it. */
const settleReplayFailure = async ({
  dependencies,
  source,
  batch,
  report,
  verdict,
  failure,
  durationMs,
}: SettleReplayFailureOptions) => {
  report.errors += 1;
  const settlement = await Result.tryPromise(
    async () =>
      await dependencies.recordFailure(batch, {
        ...failure,
        durationMs,
        verdict,
        healthyEvidence: report.applied > 0 ? "adjacent-row" : "none",
      }),
  );
  if (settlement.isErr()) {
    return "failed" as const;
  }
  const failed = countFailedOutcome(settlement.value, report);
  report.applied += Number(settlement.value === "applied");
  if (
    settlement.value === "failed" ||
    settlement.value === "retry-exhausted" ||
    settlement.value === "retry-terminal"
  ) {
    return null;
  }
  return replayFailureStop({
    mode: source.mode,
    code: failure.code,
    scope: settlement.value === "isolated" || failed ? "row" : failure.scope,
  });
};

const runReplayBatch = async ({
  dependencies,
  source,
  batch,
  report,
  verdict,
  signal,
}: RunReplayBatchOptions) => {
  const started = dependencies.now();
  const attempt = await Result.tryPromise({
    try: async () =>
      await dependencies.replay(batch, { apply: source.mode === "enrolled" }),
    catch: (cause) => cause,
  });
  const durationMs = Math.max(0, dependencies.now() - started);
  report.attempted += 1;
  const replayed = attempt.isOk() ? attempt.value : null;
  const rowErrors =
    replayed === null
      ? 1
      : replayed.outcomes.retryable + replayed.outcomes["withdraw-incomplete"];
  // A reservation is one row: the failure that stopped its run, or the
  // row-scoped failure its run recorded, is that row's.
  let failure = replayed?.failure ?? replayed?.rowFailure ?? null;
  if (signal?.aborted) {
    failure = replayFailure("tick-deadline");
  } else if (attempt.isErr()) {
    failure = classifyReplayFailure(attempt.error);
  } else if (
    failure === null &&
    (rowErrors > 0 || (replayed !== null && replayed.haltReason !== null))
  ) {
    failure = replayFailure("writer-retryable");
  }
  let stop: "failed" | "time-limit" | "retryable" | null = null;
  if (failure === null && source.mode === "enrolled" && replayed !== null) {
    const completion = await Result.tryPromise(
      async () =>
        await dependencies.completeBatch(batch, {
          report: replayed,
          durationMs,
          verdict,
          healthyEvidence: report.applied > 0 ? "adjacent-row" : "none",
        }),
    );
    if (completion.isOk()) {
      report.applied += Number(completion.value === "applied");
      report.blocked += Number(completion.value === "blocked");
      const failed = countFailedOutcome(completion.value, report);
      report.errors += Number(
        completion.value === "retryable" ||
          completion.value === "isolated" ||
          failed,
      );
      if (completion.value === "retryable") {
        stop = "failed";
      }
    } else {
      failure = replayFailure(
        signal?.aborted ? "tick-deadline" : "receipt-write",
      );
    }
  }
  if (failure !== null) {
    // A failure path never set `stop` above: completion only stops on success.
    stop = await settleReplayFailure({
      dependencies,
      source,
      batch,
      report,
      verdict,
      failure,
      durationMs,
    });
  }
  if (source.mode === "dry-run" && failure === null) {
    await dependencies.advancePreview(batch);
  }
  return { durationMs, stop };
};

type ReturnUnusedAttemptOptions = Pick<
  RunReplayBatchOptions,
  "batch" | "dependencies" | "signal" | "verdict"
> & { stop: ReplayStop };

/** Gives back the attempt spent on a row that a stopping tick never read. */
const returnUnusedAttempt = async ({
  dependencies,
  batch,
  signal,
  verdict,
  stop,
}: ReturnUnusedAttemptOptions) => {
  const cancelled = await Result.tryPromise(
    async () =>
      await dependencies.recordFailure(batch, {
        ...replayFailure(signal?.aborted ? "tick-deadline" : "tick-cancelled"),
        durationMs: 0,
        verdict,
        healthyEvidence: "none",
      }),
  );
  return cancelled.isErr() ? "failed" : stop;
};

type ReplayPickupOptions = {
  dependencies: BackgroundReplayDependencies;
  batch: BackgroundReplayBatch;
  stopRequested: () => Promise<ReplayStop | null>;
  signal: AbortSignal | undefined;
  verdict: Verdict;
};

const pickUpReplayBatch = async ({
  dependencies,
  batch,
  stopRequested,
  signal,
  verdict,
}: ReplayPickupOptions) => {
  const pickedUp = await dependencies.pickUpBatch(batch);
  if (pickedUp === "waiting") {
    return { type: "stopped", status: "retryable" } as const;
  }
  if (pickedUp === "retry-exhausted" || pickedUp === "retry-terminal") {
    return { type: "failed", outcome: pickedUp } as const;
  }
  const afterPickup = await stopRequested();
  if (afterPickup === null) {
    return { type: "ready" } as const;
  }
  return {
    type: "stopped",
    status: await returnUnusedAttempt({
      dependencies,
      batch,
      signal,
      verdict,
      stop: afterPickup,
    }),
  } as const;
};

const countEvidenceOutcome = (
  outcome: FailureEvidenceReplayOutcome,
  report: BackgroundReplayTickReport,
) => {
  report.attempted += 1;
  switch (outcome) {
    case "applied":
      report.applied += 1;
      break;
    case "blocked":
      report.blocked += 1;
      break;
    case "retryable":
      report.errors += 1;
      break;
    case "retry-exhausted":
      report.retryExhausted += 1;
      break;
    case "superseded":
      break;
    default:
      outcome satisfies never;
      panic("Unhandled retained evidence replay outcome");
  }
};

type NonDecisionReplayOptions = {
  source: BackgroundReplaySource;
  admission: Extract<
    BackgroundReplayReservation,
    { type: "advanced-rule-metadata" | "reserved-evidence" }
  >;
  replayFailureEvidence: BackgroundReplayDependencies["replayFailureEvidence"];
  report: BackgroundReplayTickReport;
  beforeDispatch: () => Promise<FailureEvidenceDispatchStop | null>;
};

const runNonDecisionReplay = async ({
  source,
  admission,
  replayFailureEvidence,
  report,
  beforeDispatch,
}: NonDecisionReplayOptions) => {
  if (admission.type === "advanced-rule-metadata") {
    report.attempted += 1;
    return null;
  }
  const result = await (
    replayFailureEvidence ??
    panic("The retained evidence replay owner is unavailable")
  )(source, admission.reservation, beforeDispatch);
  if ("stopped" in result) {
    return result.stopped;
  }
  const { outcome, failure } = result;
  countEvidenceOutcome(outcome, report);
  if (failure !== undefined && outcome !== "retryable") {
    report.errors += 1;
  }
  return failure === undefined
    ? null
    : replayFailureStop({ mode: source.mode, ...failure });
};

type GrantedBatchOptions = AdmitReplayBatchOptions &
  Pick<RunReplayBatchOptions, "report" | "signal" | "verdict">;

type GrantedBatchResult =
  | BackgroundReplayTickStatus
  | "skip-pacing"
  | {
      after: AdmitReplayBatchOptions["after"];
      durationMs: number;
    };

const runGrantedBatch = async (
  options: GrantedBatchOptions,
): Promise<GrantedBatchResult> => {
  const { source, dependencies, stopRequested } = options;
  const afterWait = await stopRequested();
  if (afterWait !== null) {
    return afterWait;
  }
  if (source.mode !== "enrolled") {
    return await admitAndRunRow(options);
  }
  const releaseSlot = await dependencies.acquireHeavySlot();
  if (releaseSlot === null) {
    return "slot-unavailable";
  }
  try {
    const afterSlot = await stopRequested();
    if (afterSlot !== null) {
      return afterSlot;
    }
    await dependencies.assertBatchOwnership(source);
    return await admitAndRunRow(options);
  } finally {
    await releaseSlot();
  }
};

const admitAndRunRow = async ({
  source,
  dependencies,
  after,
  stopRequested,
  report,
  signal,
  verdict,
}: GrantedBatchOptions): Promise<GrantedBatchResult> => {
  const admission = await admitReplayBatch({
    source,
    dependencies,
    after,
    stopRequested,
  });
  if (admission.type === "stopped") {
    return admission.status;
  }
  if (admission.type === "budget-exhausted") {
    return "budget-exhausted";
  }
  if (admission.type === "empty") {
    return "complete";
  }
  if (admission.type === "preview-exhausted") {
    report.attempted += 1;
    report.errors += 1;
    countFailedOutcome("failed", report);
    return { after: admission.decisionId, durationMs: 0 };
  }
  const afterAdmission = await stopRequested();
  if (afterAdmission !== null) {
    // A dry run spends the attempt on admission, an enrolled one on pickup.
    return source.mode === "dry-run" && admission.type === "reserved"
      ? await returnUnusedAttempt({
          dependencies,
          batch: admission.batch,
          signal,
          verdict,
          stop: afterAdmission,
        })
      : afterAdmission;
  }
  if (admission.type !== "reserved") {
    const startedAt = dependencies.now();
    const stop = await runNonDecisionReplay({
      source,
      admission,
      replayFailureEvidence: dependencies.replayFailureEvidence,
      report,
      beforeDispatch: stopRequested,
    });
    return stop ?? { after, durationMs: dependencies.now() - startedAt };
  }
  const batch = admission.batch;
  if (source.mode === "enrolled") {
    const pickedUp = await pickUpReplayBatch({
      dependencies,
      batch,
      stopRequested,
      signal,
      verdict,
    });
    if (pickedUp.type === "stopped") {
      return pickedUp.status;
    }
    if (pickedUp.type === "failed") {
      report.attempted += 1;
      countFailedOutcome(pickedUp.outcome, report);
      report.errors += 1;

      return "skip-pacing";
    }
  }
  const replayResult = await runReplayBatch({
    dependencies,
    source,
    batch,
    report,
    verdict,
    signal,
  });
  return (
    replayResult.stop ?? {
      after: batch.decisionId,
      durationMs: replayResult.durationMs,
    }
  );
};

/** Each batch owns a session slot across remote I/O and yields it before pacing. */
const runReplayLoop = async ({
  dependencies,
  source,
  report,
  finish,
  start,
  rowLimit,
  maxRows,
  maxDurationMs,
  healthConfig,
  signal,
}: ReplayLoopOptions): Promise<BackgroundReplayTickReport> => {
  const config = { ...healthConfig, minSize: 1, maxSize: 1 };
  let state = await loadReplayGate({ dependencies, source, config });
  let lastDurationMs: number | null = null;
  let after: SafeId<"caseLawDecision"> | null = null;
  const stopRequested = async () => {
    if (signal?.aborted) {
      return "time-limit" as const;
    }
    if (await dependencies.killRequested(source)) {
      return "killed" as const;
    }
    return dependencies.now() - start >= maxDurationMs
      ? ("time-limit" as const)
      : null;
  };
  const rowLimitStatus =
    source.mode === "enrolled" && source.dailyBudget < maxRows
      ? "budget-exhausted"
      : "row-limit";
  const afterRow = async (sleepMs: number) => {
    if (report.attempted >= rowLimit) {
      return rowLimitStatus;
    }
    if (sleepMs <= 0) {
      return null;
    }
    if (dependencies.now() - start + sleepMs >= maxDurationMs) {
      return "time-limit" as const;
    }
    await dependencies.sleep(sleepMs);
    return null;
  };
  while (report.attempted < rowLimit) {
    const beforeHealth = await stopRequested();
    if (beforeHealth !== null) {
      return finish(beforeHealth);
    }
    if (state.holdUntil !== null && dependencies.now() < state.holdUntil) {
      report.heldTooLong = isHeldTooLong(
        state,
        dependencies.now(),
        healthConfig,
      );
      return finish("held");
    }
    const readVerdict = await Result.tryPromise(dependencies.gate);
    const verdict = readVerdict.isOk()
      ? readVerdict.value
      : ({ kind: "unknown", signals: [] } satisfies Verdict);
    const plan = nextBatch({
      state,
      verdict,
      lastDurationMs,
      config,
      clock: dependencies.now,
    });
    state = plan.state;
    if (source.mode === "enrolled") {
      await dependencies.saveGateState(source, state);
    }
    if (plan.action === "hold") {
      report.heldTooLong = isHeldTooLong(
        state,
        dependencies.now(),
        healthConfig,
      );
      return finish("held");
    }
    // A kill flipped during health I/O must not reserve another row.
    const afterHealth = await stopRequested();
    if (afterHealth !== null) {
      return finish(afterHealth);
    }
    const remainingMs = Math.floor(
      maxDurationMs - (dependencies.now() - start),
    );
    if (remainingMs <= 0) {
      return finish("time-limit");
    }
    const releaseLane = await dependencies.acquireBatchLane(remainingMs);
    if (releaseLane === null) {
      return finish("time-limit");
    }
    // The store reserves one decision or evidence item. Yield even on
    // terminal pickup, before the next health sample or pacing sleep.
    let result;
    try {
      result = await runGrantedBatch({
        source,
        dependencies,
        after,
        stopRequested,
        report,
        signal,
        verdict,
      });
    } finally {
      // The cancelled backend releases its locks and rejects further SQL.
      if (!signal?.aborted) {
        await releaseLane();
      }
    }
    if (result === "skip-pacing") {
      continue;
    }
    if (typeof result === "string") {
      return finish(result);
    }
    after = result.after;
    lastDurationMs = result.durationMs;
    // Read once both locks are back: a deadline or kill that arrived during
    // their release ends the tick before pacing or the row limit does.
    const afterRelease = await stopRequested();
    if (afterRelease !== null) {
      return finish(afterRelease);
    }
    const paced = await afterRow(plan.sleepMs);
    if (paced !== null) {
      return finish(paced);
    }
  }
  return finish("row-limit");
};

/** One decision per batch bounds interruption, reservation, and budget accounting. */
export const runBackgroundReplayTick = async ({
  dependencies,
  maxRows,
  maxDurationMs,
  healthConfig = replayHealthConfig(),
  signal,
}: BackgroundReplayTickOptions): Promise<BackgroundReplayTickReport> => {
  if (
    !Number.isSafeInteger(maxRows) ||
    maxRows < 1 ||
    !Number.isFinite(maxDurationMs) ||
    maxDurationMs <= 0
  ) {
    panic("Replay tick bounds must be positive");
  }
  const start = dependencies.now();
  const admission = signal?.aborted
    ? Result.err(signal.reason)
    : await Result.tryPromise(dependencies.gate);
  if (signal?.aborted) {
    const report: BackgroundReplayTickReport = {
      status: "time-limit",
      source: null,
      attempted: 0,
      applied: 0,
      blocked: 0,
      errors: 0,
      failed: 0,
      retryExhausted: 0,
      retryTerminal: 0,
      heldTooLong: false,
    };
    dependencies.metric(report);
    return report;
  }
  if (
    admission.isErr() ||
    (admission.value.kind !== "normal" && admission.value.kind !== "degraded")
  ) {
    const report: BackgroundReplayTickReport = {
      status: "held",
      source: null,
      attempted: 0,
      applied: 0,
      blocked: 0,
      errors: 0,
      failed: 0,
      retryExhausted: 0,
      retryTerminal: 0,
      heldTooLong: false,
    };
    dependencies.metric(report);
    return report;
  }
  const source = await dependencies.chooseSource();
  const report: BackgroundReplayTickReport = {
    status: "empty",
    source,
    attempted: 0,
    applied: 0,
    blocked: 0,
    errors: 0,
    failed: 0,
    retryExhausted: 0,
    retryTerminal: 0,
    heldTooLong: false,
  };
  dependencies.trackReport(report);
  const finish = (status: BackgroundReplayTickStatus) => {
    report.status = status;
    dependencies.metric(report);
    return report;
  };
  if (source === null) {
    return finish("empty");
  }
  const rowLimit = Math.min(maxRows, source.dailyBudget);
  if (!Number.isSafeInteger(source.dailyBudget) || source.dailyBudget < 1) {
    panic("Replay source daily budget must be a positive integer");
  }
  if (await dependencies.killRequested(source)) {
    return finish("killed");
  }

  const held = await dependencies.loadGateState(source);
  if (
    held !== null &&
    held.holdUntil !== null &&
    dependencies.now() < held.holdUntil
  ) {
    report.heldTooLong = isHeldTooLong(held, dependencies.now(), healthConfig);
    return finish("held");
  }
  let releaseLease: (() => Promise<void>) | null = null;
  try {
    if (source.mode === "enrolled") {
      releaseLease = await dependencies.acquireLease(source);
      if (releaseLease === null) {
        return finish("lease-unavailable");
      }
    }
    return await runReplayLoop({
      dependencies,
      source,
      report,
      finish,
      start,
      rowLimit,
      maxRows,
      maxDurationMs,
      healthConfig,
      signal,
    });
  } finally {
    await releaseLease?.();
  }
};
