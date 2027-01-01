import { panic, Result } from "better-result";
import { type SQL, sql } from "drizzle-orm";

import {
  BackfillFailedError,
  BackfillHeldError,
  BackfillLockWaitError,
  BackfillStoppedError,
} from "@stll/db-load-gate/backfill-pass";
import {
  backfillHeartbeat,
  combine,
  decideStart,
  initialBatchState,
} from "@stll/db-load-gate/health";
import type {
  BatchState,
  HealthConfig,
  Signal,
  Verdict,
} from "@stll/db-load-gate/health";
import {
  AUTOVACUUM_SQL,
  autovacuumOnTarget,
  busyWindow,
  LONG_TRANSACTION_SQL,
  longTransaction,
} from "@stll/db-load-gate/indicators";
import {
  createHeavyWorkSlot,
  type HeavyWorkSession,
  tryAcquireBackfillTransactionSlot,
  tryAcquireRefreshTransactionSlot,
} from "@stll/db-load-gate/slot";
import { Temporal } from "@stll/time";

import { loadGateHealthConfig } from "@/api/env-online-index";
import { admitCaseLawPopulationMaintenance } from "@/api/lib/case-law/population-maintenance-admission";
import { getPgErrorCode } from "@/api/lib/pg-error";

import {
  createEbsSignalReader,
  resolveEbsConfiguration,
} from "../lib/db/ebs-signal-reader";
import { executedRows } from "../lib/db/executed-rows";
import { runReadCommittedUnit } from "../lib/db/read-committed-unit";
import {
  isLockWaitRefusal,
  isPgError,
  lockWaitRelation,
  PG_ERROR,
} from "../lib/pg-error";
import type { IngestionTransactionRunner } from "../lib/replay-safe-ingestion";
import { isRecord } from "../lib/type-guards";
import type {
  AdaptiveBackfillOptions,
  BackfillCheckpoint,
} from "./adaptive-backfill";
import { runAdaptiveBackfillBatch } from "./adaptive-backfill";
import {
  createBoundedIndicatorQuery,
  isDeniedIndicatorCause,
  LoadIndicatorsDeniedError,
  warnIndicatorFailure,
} from "./indicator-query";
import type {
  IndicatorFailureCause,
  IndicatorQuery,
  IndicatorWarningReporter,
} from "./indicator-query";
import type {
  OnlineMigrationConnection,
  OnlineMigrationParam,
} from "./online-migration-connection";
import type { Transaction } from "./root";
import type { CreateIngestionDbOptions } from "./scoped";
import { setSharedQueryTimeouts } from "./shared-pool-timeouts";

export {
  BackfillFailedError,
  BackfillHeldError,
  BackfillLockWaitError,
} from "@stll/db-load-gate/backfill-pass";

type Query = IndicatorQuery;

/**
 * How governed work contends on the tables it writes, which decides the load
 * signals that hold it.
 *
 * - `write`: it writes the table's rows. A long transaction holding a lock on
 *   the table would make it queue, and autovacuum working on the table is
 *   competing for the same pages, so both hold it.
 * - `shared-read`: it only reads the table under shared locks and writes
 *   elsewhere. Neither signal describes contention it can cause or suffer, so
 *   neither holds it.
 * - `ordinary-saves`: it repeats the small write a person's own save makes,
 *   one record per transaction with a bounded wait for its locks. A lock held
 *   for long fails that one record instead of queueing the work, and
 *   autovacuum meets no more pages than it does from saves, so no table
 *   decides it and it names none.
 *
 * - `bounded-batch`: a fixed page of queue work with a short local lock
 *   timeout. A blocked write rolls back the page for a later run.
 *
 * The IO and byte balance and the configured busy windows hold every kind:
 * they describe the database as a whole, which every reader shares.
 */
export const BACKFILL_TABLE_CONTENTION = {
  WRITE: "write",
  SHARED_READ: "shared-read",
  ORDINARY_SAVES: "ordinary-saves",
  BOUNDED_BATCH: "bounded-batch",
} as const;

/** The kinds of work that name the table they contend on. */
export type BackfillTableContention = Exclude<
  (typeof BACKFILL_TABLE_CONTENTION)[keyof typeof BACKFILL_TABLE_CONTENTION],
  TableFreeLoad["tableContention"]
>;

export type BackfillRunStatus = ReturnType<typeof backfillHeartbeat> & {
  transitionEvent?: "backfill.yielded" | "backfill.resumed";
};

/**
 * What a batch statement timeout ends the step with. Every policy shrinks
 * the batch, holds it at the minimum size and stops it past the governor's
 * holds; `hold` (the default) waits the hold out, `fail` also fails the
 * step at once, and `maxConsecutive` fails it after that many timeouts.
 */
type StatementTimeoutPolicy =
  | "hold"
  | "fail"
  | { maxConsecutive: number; isStatementTimeout: (cause: unknown) => boolean };

const adaptiveTimeoutOptions = (policy: StatementTimeoutPolicy) =>
  typeof policy === "object"
    ? {
        isStatementTimeout: policy.isStatementTimeout,
        maxConsecutiveStatementTimeouts: policy.maxConsecutive,
      }
    : {
        isStatementTimeout: (cause: unknown) =>
          isPgError(cause, PG_ERROR.QUERY_CANCELED),
      };

type RuntimeOptions = {
  name: string;
  tableName: string;
  /** How the work contends on `tableName`; `write` when omitted. */
  tableContention?: BackfillTableContention | undefined;
  initialSize: number;
  initialCursor?: string | null;
  config?: HealthConfig | undefined;
  clock?: (() => number) | undefined;
  readVerdict?: (() => Promise<Verdict>) | undefined;
  /** The IO and byte balance reading; the configured RDS metrics when omitted. */
  readEbsSignal?: (() => Promise<Signal>) | undefined;
  log?: ((record: unknown) => void) | undefined;
  reporting?: "detailed" | "changes";
  statementTimeoutPolicy?: StatementTimeoutPolicy;
  observeStatus?: ((record: BackfillRunStatus) => void) | undefined;
};
type BatchWork<BatchTransaction, Value> = (options: {
  tx: BatchTransaction;
  size: number;
  cursor: string | null;
}) => Promise<{ cursor: string | null; done: boolean; value: Value }>;
type DatabaseRuntimeOptions<BatchTransaction> = RuntimeOptions & {
  runInTransaction: IngestionTransactionRunner<BatchTransaction>;
  transactionQuery: (tx: BatchTransaction) => Query;
  slot: {
    tryAcquire: (tx: NoInfer<BatchTransaction>) => Promise<boolean>;
    release: () => void | Promise<void>;
  };
  close: () => Promise<void>;
};

/** Every backfill checkpoint row starts from this seed; an existing row stays. */
export const BACKFILL_SEED_SQL =
  "INSERT INTO database_backfill_states (name, cursor, batch) VALUES ($1, $2, $3::text::jsonb) ON CONFLICT (name) DO NOTHING";

export const backfillSeedParams = ({
  name,
  initialCursor,
  config,
  initialSize,
}: {
  name: string;
  initialCursor: string | null;
  config: HealthConfig;
  initialSize: number;
}): [string, string | null, string] => [
  name,
  initialCursor,
  JSON.stringify({ ...initialBatchState(config), size: initialSize }),
];

/**
 * Write the checkpoint row the first step would write, leaving an existing
 * row as it is, under the batch timeouts. A task that pages only once it
 * claims work seeds each run, so its checkpoint exists, and the heartbeat
 * reports it, while there is no work.
 */
const seedCheckpoint = async (
  q: Query,
  seed: Parameters<typeof backfillSeedParams>[0],
) => {
  await setSharedQueryTimeouts(q, {
    statementTimeoutMs: seed.config.batchStatementTimeoutMs,
    lockTimeoutMs: seed.config.batchLockTimeoutMs,
  });
  await q(BACKFILL_SEED_SQL, backfillSeedParams(seed));
};

/**
 * A stored hold cause. Older checkpoints recorded none, and a cause this
 * build does not know reads the same way: a held one as `other`, a runnable
 * one as none. Every reader of a stored checkpoint's cause goes through here.
 */
export const decodeHoldCause = (
  holdCause: unknown,
  heldSince: unknown,
): BatchState["holdCause"] => {
  switch (holdCause) {
    case "load":
    case "other":
    case "statement_timeout":
      return holdCause;
    default:
      return heldSince === null || heldSince === undefined ? null : "other";
  }
};

export const decodeCheckpoint = (row: unknown) => {
  if (!isRecord(row) || !isRecord(row["batch"])) {
    return panic("Invalid backfill checkpoint");
  }
  const b = row["batch"];
  const cursor = row["cursor"];
  const holdCause = b["holdCause"];
  const consecutive = b["consecutiveStatementTimeouts"];
  const minSizeTimeouts = b["minSizeTimeouts"];
  const isCount = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (cursor !== null && typeof cursor !== "string") {
    return panic("Invalid backfill checkpoint cursor");
  }
  if (
    typeof b["size"] !== "number" ||
    typeof b["sleepMs"] !== "number" ||
    typeof b["stableBatches"] !== "number" ||
    typeof b["holdCount"] !== "number" ||
    !(
      b["smoothedDurationMs"] === null ||
      typeof b["smoothedDurationMs"] === "number"
    ) ||
    !(b["heldSince"] === null || typeof b["heldSince"] === "number") ||
    !(b["holdUntil"] === null || typeof b["holdUntil"] === "number") ||
    (consecutive !== undefined && !isCount(consecutive)) ||
    (minSizeTimeouts !== undefined && !isCount(minSizeTimeouts))
  ) {
    return panic("Invalid backfill batch state");
  }
  const decodedCause = decodeHoldCause(holdCause, b["heldSince"]);
  return {
    cursor,
    batch: {
      size: b["size"],
      sleepMs: b["sleepMs"],
      stableBatches: b["stableBatches"],
      holdCount: b["holdCount"],
      smoothedDurationMs: b["smoothedDurationMs"],
      heldSince: b["heldSince"],
      holdCause: decodedCause,
      holdUntil: b["holdUntil"],
      // Older checkpoints counted no timeouts at the minimum size.
      minSizeTimeouts:
        typeof minSizeTimeouts === "number" ? minSizeTimeouts : 0,
      ...(consecutive === undefined
        ? {}
        : { consecutiveStatementTimeouts: consecutive }),
    },
  } satisfies BackfillCheckpoint<string | null>;
};

type EbsSignalOptions = { clock: () => number; config: HealthConfig };
const createCachedEbsSignalReader = ({ clock, config }: EbsSignalOptions) => {
  const initializeReader = async () => {
    const { envDbLoadGate } = await import("../env-db-load-gate");
    return createEbsSignalReader({
      configuration: resolveEbsConfiguration(envDbLoadGate),
      clock,
      config,
    });
  };
  let initialized: ReturnType<typeof initializeReader> | undefined;
  return async () => {
    initialized ??= initializeReader();
    return await (
      await initialized
    )();
  };
};

type TableSignalOptions = {
  query: Query;
  tableName: string;
  clock: () => number;
  config: HealthConfig;
};

/** A writer queues behind long lock holders and races autovacuum on its table. */
const writeContentionSignals = ({
  query,
  tableName,
  clock,
  config,
}: TableSignalOptions): Promise<Signal>[] => [
  longTransaction({
    read: async () => {
      const row = (await query(LONG_TRANSACTION_SQL, ["table", tableName])).at(
        0,
      );
      return isRecord(row) &&
        typeof row["ageMs"] === "number" &&
        typeof row["observedAt"] === "string"
        ? { ageMs: row["ageMs"], observedAt: row["observedAt"] }
        : null;
    },
    now: clock,
    config,
  }),
  autovacuumOnTarget({
    read: async () => {
      const row = (await query(AUTOVACUUM_SQL, [tableName])).at(0);
      return isRecord(row) &&
        typeof row["active"] === "boolean" &&
        typeof row["observedAt"] === "string"
        ? { active: row["active"], observedAt: row["observedAt"] }
        : null;
    },
    now: clock,
    config,
    kind: "backfill_batch",
  }),
];

/** The signals that describe contention on the work's own table. */
const tableSignals = (
  contention: BackfillTableContention,
  options: TableSignalOptions,
): Promise<Signal>[] => {
  switch (contention) {
    case BACKFILL_TABLE_CONTENTION.WRITE:
      return writeContentionSignals(options);
    case BACKFILL_TABLE_CONTENTION.SHARED_READ:
      return [];
    default: {
      contention satisfies never;
      return panic("Unknown backfill table contention");
    }
  }
};

const createVerdictReader = ({
  query,
  tableName,
  tableContention = BACKFILL_TABLE_CONTENTION.WRITE,
  clock,
  config,
  sharedReadEbsSignal,
}: TableSignalOptions & {
  tableContention?: BackfillTableContention | undefined;
  sharedReadEbsSignal?: (() => Promise<Signal>) | undefined;
}) => {
  const readEbsSignal =
    sharedReadEbsSignal ?? createCachedEbsSignalReader({ clock, config });
  return async () =>
    combine(
      await Promise.all([
        readEbsSignal(),
        ...tableSignals(tableContention, { query, tableName, clock, config }),
        Promise.resolve(busyWindow({ now: clock, config })),
      ]),
    );
};

type RuntimeReportingOptions = {
  reporting: NonNullable<RuntimeOptions["reporting"]>;
  log: NonNullable<RuntimeOptions["log"]>;
  observeStatus: RuntimeOptions["observeStatus"];
};
type RuntimeDecision = {
  status: BackfillBatchResult["status"];
  verdict: Verdict;
  holdCause: BatchState["holdCause"];
};

const createRuntimeReporter = ({
  log,
  observeStatus,
  reporting,
}: RuntimeReportingOptions) => {
  let previousDecision: string | undefined;
  let summary: BackfillRunStatus | undefined;
  let firstTransition: BackfillRunStatus["transitionEvent"];
  return {
    logBatch: reporting === "detailed" ? log : () => undefined,
    logDecision: ({ status, verdict, holdCause }: RuntimeDecision) => {
      if (reporting === "detailed") {
        return;
      }
      const settledStatus = status === "done" ? "advanced" : status;
      const identity = JSON.stringify({
        status: settledStatus,
        verdict: verdict.kind,
        signals: verdict.signals.map(({ indicator, kind, reason }) => ({
          indicator,
          kind,
          reason,
        })),
        holdCause,
      });
      if (identity === previousDecision) {
        return;
      }
      log({
        action: "batch_decision",
        status: settledStatus,
        verdict,
        holdCause,
      });
      previousDecision = identity;
    },
    recordStatus: (record: ReturnType<typeof backfillHeartbeat>) => {
      if (reporting === "detailed") {
        observeStatus?.(record);
        return;
      }
      if (
        firstTransition === undefined &&
        (record.event === "backfill.yielded" ||
          record.event === "backfill.resumed")
      ) {
        firstTransition = record.event;
      }
      summary =
        firstTransition === undefined
          ? record
          : {
              ...record,
              event: record.event ?? firstTransition,
              transitionEvent: firstTransition,
            };
    },
    flush: () => {
      if (summary === undefined) {
        return;
      }
      const record = summary;
      summary = undefined;
      observeStatus?.(record);
    },
  };
};

type BackfillBatchResult = Awaited<ReturnType<typeof runAdaptiveBackfillBatch>>;

type BackfillDeferralOptions = {
  name: string;
  result: BackfillBatchResult;
  statementTimeoutPolicy: StatementTimeoutPolicy;
};
const throwIfBackfillDeferred = ({
  name,
  result,
  statementTimeoutPolicy,
}: BackfillDeferralOptions) => {
  if (result.status === "stopped") {
    const holdUntil =
      result.checkpoint.batch.holdUntil ??
      panic("A governor stop carries its quarantine end");
    throw new BackfillStoppedError({
      message: `Backfill ${name} stopped: its smallest batch timed out ${String(result.timeouts)} times in a row and is quarantined until ${Temporal.Instant.fromEpochMilliseconds(holdUntil).toString()}; fix the query or its index, then rerun to resume`,
      cause: result.error,
      reason: "statement_timeout_at_min_size",
      timeouts: result.timeouts,
      holdUntil,
    });
  }
  if (
    result.status === "retry" &&
    (statementTimeoutPolicy === "fail" ||
      (typeof statementTimeoutPolicy === "object" &&
        (result.checkpoint.batch.consecutiveStatementTimeouts ?? 0) >=
          statementTimeoutPolicy.maxConsecutive))
  ) {
    throw new BackfillFailedError({
      message: `Backfill ${name} batch failed (statement timeout)`,
      cause: result.error,
      holdUntil: result.checkpoint.batch.holdUntil,
      heldSince: result.checkpoint.batch.heldSince,
    });
  }
  if (result.status === "held" || result.status === "retry") {
    throw new BackfillHeldError({
      message: `Backfill ${name} deferred (${result.status})`,
      holdUntil: result.checkpoint.batch.holdUntil,
      heldSince: result.checkpoint.batch.heldSince,
      heldBy: result.verdict.signals.filter(
        ({ kind }) => kind === "stop" || kind === "unknown",
      ),
    });
  }
};

/**
 * A batch runs under the lock timeout this runtime sets, and a failed batch
 * rolled back whole: a lost lock wait moved nothing, so it is the pass's to
 * retry, not a failure of the run. Any other failure passes unchanged.
 */
const lostLockWaitOr = (name: string, cause: unknown): unknown => {
  if (cause instanceof BackfillLockWaitError || !isLockWaitRefusal(cause)) {
    return cause;
  }
  const relation = lockWaitRelation(cause);
  return new BackfillLockWaitError({
    message: `Backfill ${name} batch waited on a lock${relation === null ? "" : ` on ${relation}`} past its timeout; nothing moved`,
    relation,
    cause,
  });
};

/** Runs one batch, rethrowing a lost lock wait as `BackfillLockWaitError`. */
const runBackfillBatch = async <BatchTransaction, Item, Cursor>(
  name: string,
  options: AdaptiveBackfillOptions<BatchTransaction, Item, Cursor>,
) => {
  const attempted = await Result.tryPromise({
    try: async () => await runAdaptiveBackfillBatch(options),
    catch: (cause: unknown) => lostLockWaitOr(name, cause),
  });
  if (attempted.isErr()) {
    throw attempted.error;
  }
  return attempted.value;
};

type SettledMaintenanceVerdictReaderOptions = Omit<
  Parameters<typeof admitCaseLawPopulationMaintenance>[0],
  "query" | "verdict"
> & {
  indicators: { query: Query; settle: () => Promise<void> };
  readHealth: () => Promise<Verdict>;
};

/** Finish cancelled indicator reads before the reserved session starts work. */
const createSettledMaintenanceVerdictReader =
  ({
    indicators,
    readHealth,
    ...admission
  }: SettledMaintenanceVerdictReaderOptions) =>
  async () => {
    try {
      return await admitCaseLawPopulationMaintenance({
        ...admission,
        query: indicators.query,
        verdict: await readHealth(),
      });
    } finally {
      await indicators.settle();
    }
  };

const createRuntime = <BatchTransaction>({
  name,
  tableName,
  tableContention,
  initialSize,
  initialCursor = null,
  runInTransaction,
  transactionQuery,
  slot,
  close,
  config = loadGateHealthConfig(),
  clock = () => Temporal.Now.instant().epochMilliseconds,
  readVerdict,
  readEbsSignal,
  observeStatus,
  reporting = "detailed",
  statementTimeoutPolicy = "hold",
  log = (record) =>
    process.stderr.write(
      `${JSON.stringify({ event: "database_backfill_decision", name, record })}\n`,
    ),
}: DatabaseRuntimeOptions<BatchTransaction>) => {
  const indicatorQueries = createBoundedIndicatorQuery({
    runInTransaction,
    transactionQuery,
    readTimeoutMs: config.readTimeoutMs,
  });
  const readHealth =
    readVerdict ??
    createVerdictReader({
      query: indicatorQueries.query,
      tableName,
      tableContention,
      clock,
      config,
      sharedReadEbsSignal: readEbsSignal,
    });
  const readSettledVerdict = createSettledMaintenanceVerdictReader({
    indicators: indicatorQueries,
    warn: (event, attributes) => log({ event, ...attributes }),
    readHealth,
    tableName,
    tableContention,
    name,
    clock,
  });
  const seedOptions = { name, initialCursor, config, initialSize };
  const readCheckpoint = async (tx: BatchTransaction) => {
    const q = transactionQuery(tx);
    await seedCheckpoint(q, seedOptions);
    const checkpoint = decodeCheckpoint(
      (
        await q(
          "SELECT cursor, batch FROM database_backfill_states WHERE name = $1 FOR UPDATE",
          [name],
        )
      ).at(0),
    );
    const size = Math.min(
      config.maxSize,
      Math.max(config.minSize, checkpoint.batch.size),
    );
    const sleepMs = Math.min(
      config.maxSleepMs,
      Math.max(config.minSleepMs, checkpoint.batch.sleepMs),
    );
    if (
      size !== checkpoint.batch.size ||
      sleepMs !== checkpoint.batch.sleepMs
    ) {
      log({
        action: "checkpoint_clamped",
        previous: {
          size: checkpoint.batch.size,
          sleepMs: checkpoint.batch.sleepMs,
        },
        size,
        sleepMs,
        config,
      });
      checkpoint.batch.size = size;
      checkpoint.batch.sleepMs = sleepMs;
    }
    return checkpoint;
  };
  const persistCheckpoint = async (
    tx: BatchTransaction,
    checkpoint: BackfillCheckpoint<string | null>,
  ) => {
    await transactionQuery(tx)(
      "UPDATE database_backfill_states SET cursor = $2, batch = $3::text::jsonb, updated_at = now() WHERE name = $1",
      [name, checkpoint.cursor, JSON.stringify(checkpoint.batch)],
    );
  };
  const reporter = createRuntimeReporter({ log, observeStatus, reporting });
  const step = async <Value>(work: BatchWork<BatchTransaction, Value>) => {
    const completion: { result?: { value: Value } } = {};
    let previousHeldSince: number | null = null;
    const result = await runBackfillBatch(name, {
      runInTransaction,
      config,
      clock,
      log: reporter.logBatch,
      readVerdict: readSettledVerdict,
      slot,
      readCheckpoint: async (tx) => {
        const checkpoint = await readCheckpoint(tx);
        previousHeldSince = checkpoint.batch.heldSince;
        return checkpoint;
      },
      persistCheckpoint,
      // Work is already a bounded, idempotent SQL batch. It executes in the
      // checkpoint transaction; external I/O must be performed beforehand.
      selectPage: async (tx, cursor, size) => {
        const batch = await work({ tx, cursor, size });
        completion.result = { value: batch.value };
        // A completed pass resets its cursor so later rule changes or source
        // updates can rescan lower keys; each write still needs its predicate.
        return {
          items: [],
          cursor: batch.done ? null : batch.cursor,
          done: batch.done,
        };
      },
      needsWork: () => false,
      persistItems: () => undefined,
      ...adaptiveTimeoutOptions(statementTimeoutPolicy),
    });
    reporter.logDecision({
      status: result.status,
      verdict: result.verdict,
      holdCause: result.checkpoint.batch.holdCause,
    });
    reporter.recordStatus(
      backfillHeartbeat({
        name,
        state: result.checkpoint.batch,
        previousHeldSince,
        verdict: result.verdict,
        now: clock(),
        config,
      }),
    );
    throwIfBackfillDeferred({ name, result, statementTimeoutPolicy });
    const completedBatch =
      completion.result ?? panic("Backfill batch completed without a result");
    return {
      done: result.status === "done",
      cursor: result.checkpoint.cursor,
      sleepMs: result.checkpoint.batch.sleepMs,
      value: completedBatch.value,
    };
  };
  const recordCompletion = async (
    confirm: (tx: BatchTransaction) => Promise<boolean>,
  ) => {
    const completed = await runInTransaction(async (tx) => {
      const checkpoint = await readCheckpoint(tx);
      if (!(await confirm(tx))) {
        return null;
      }
      // Completion is confirmed against the actual work under this row lock,
      // so a hold left by another worker must not survive completed work.
      // During a rolling deploy an older replica may confirm its older unit
      // set and clear a newer replica's hold. This can reset heldSince/backoff
      // until the next run. Every new unit still reads load and acquires its
      // heavy slot, but a cleared latch can admit throttled work from hardFloor
      // upward instead of waiting for resumeFloor; startFloor separates normal
      // from throttled work. Holds may flap each minute during the rollout,
      // resetting heldSince/backoff, so held-too-long cannot fire until the
      // newer build records its first admission. This bounded rollout tradeoff
      // prevents a concurrent worker's hold from surviving completed work.
      const batch = {
        ...initialBatchState(config),
        size: checkpoint.batch.size,
        sleepMs: checkpoint.batch.sleepMs,
      };
      await persistCheckpoint(tx, { cursor: null, batch });
      return { batch, previousHeldSince: checkpoint.batch.heldSince };
    });
    if (completed === null) {
      return;
    }
    reporter.recordStatus(
      backfillHeartbeat({
        name,
        state: completed.batch,
        previousHeldSince: completed.previousHeldSince,
        verdict: { kind: "normal", signals: [] },
        now: clock(),
        config,
      }),
    );
  };
  return {
    step,
    /** Seed the checkpoint without a page; see seedCheckpoint. */
    seed: async () => {
      await runInTransaction(async (tx) => {
        await seedCheckpoint(transactionQuery(tx), seedOptions);
      });
    },
    recordCompletion,
    close: async () => {
      try {
        await close();
      } finally {
        reporter.flush();
      }
    },
  };
};

/**
 * A Drizzle transaction as a raw-statement connection, its `$n` placeholders
 * bound as parameters: what a walk written for a migrate connection reads
 * and writes through inside a scheduler batch.
 */
export const drizzleQuery =
  (tx: { execute: (statement: SQL) => PromiseLike<unknown> }) =>
  async (
    statement: string,
    parameters: readonly OnlineMigrationParam[] = [],
  ): Promise<readonly unknown[]> => {
    // PgDialect emits the same numbered scalar parameters as the raw repair connections.
    const fragments = statement.split(/\$(\d+)/u);
    const parts = fragments.map((fragment, index) =>
      index % 2 === 0
        ? sql.raw(fragment)
        : sql`${parameters[Number(fragment) - 1]}`,
    );
    return executedRows(await tx.execute(sql.join(parts, sql``)));
  };

/** Read settled health signals without holding a transaction across replay I/O. */
export const createScriptBackfillHealthReader = ({
  warn = (event, attributes) =>
    process.stderr.write(`${JSON.stringify({ event, ...attributes })}\n`),
  db,
  tableName,
  clock,
  config = loadGateHealthConfig(),
}: {
  db: { transaction: IngestionTransactionRunner<Transaction> };
  warn?: IndicatorWarningReporter;
  tableName: string;
  clock: () => number;
  config?: HealthConfig;
}) => {
  const bounded = createBoundedIndicatorQuery({
    runInTransaction: db.transaction.bind(db),
    transactionQuery: (tx: Transaction) => drizzleQuery(tx),
    readTimeoutMs: config.readTimeoutMs,
  });
  const readHealth = createVerdictReader({
    query: bounded.query,
    tableName,
    clock,
    config,
  });
  return {
    readVerdict: async () =>
      await admitCaseLawPopulationMaintenance({
        query: bounded.query,
        warn,
        tableName,
        clock,
        verdict: await readHealth(),
      }),
    settle: bounded.settle,
  };
};

type ScriptPageAdmissionOptions = {
  health: Pick<
    ReturnType<typeof createScriptBackfillHealthReader>,
    "readVerdict" | "settle"
  >;
  config: HealthConfig;
  clock: () => number;
  /** The script's stop: a stopped script is admitted no page. */
  signal: AbortSignal;
};

/**
 * Admit one page a script reads outside a runtime's step, whether the run
 * writes or only reports: a verdict that holds batches holds the page too, as
 * the `BackfillHeldError` a pass waits out. Returns the pause owed after it.
 */
export const admitScriptPage = async ({
  health,
  config,
  clock,
  signal,
}: ScriptPageAdmissionOptions): Promise<{ sleepMs: number }> => {
  signal.throwIfAborted();
  const verdict = await (async () => {
    try {
      return await health.readVerdict();
    } finally {
      await health.settle();
    }
  })();
  signal.throwIfAborted();
  if (decideStart(verdict, "backfill_batch", config).decision === "wait") {
    const now = clock();
    throw new BackfillHeldError({
      message: "The database-load brake holds the next page",
      holdUntil: now + config.holdBackoffMs,
      heldSince: now,
      heldBy: verdict.signals,
    });
  }
  return { sleepMs: config.minSleepMs };
};

const innermostMessage = (error: unknown): string => {
  let node = error;
  for (
    let depth = 0;
    depth < 10 && isRecord(node) && isRecord(node["cause"]);
    depth += 1
  ) {
    node = node["cause"];
  }
  return isRecord(node) && typeof node["message"] === "string"
    ? node["message"]
    : String(error);
};

const indicatorFailureCause = (error: unknown): IndicatorFailureCause => {
  const state = getPgErrorCode(error);
  if (state === "42883") {
    return "function_missing";
  }
  if (state !== "42501") {
    return "read_error";
  }
  let node = error;
  for (let depth = 0; depth < 10 && isRecord(node); depth += 1) {
    if (node["detail"] === "owner_lacks_visibility") {
      return "owner_lacks_visibility";
    }
    if (node["detail"] === "target_access_denied") {
      return "target_access_denied";
    }
    node = node["cause"];
  }
  return "execute_denied";
};

type UnconfiguredEbsOptions = {
  verdict: Verdict;
  now: number;
  warn: IndicatorWarningReporter;
};

const warnUnconfiguredEbs = async ({
  verdict,
  now,
  warn,
}: UnconfiguredEbsOptions): Promise<void> => {
  const { envDbLoadGate } = await import("../env-db-load-gate");
  if (
    verdict.signals.some(
      ({ indicator, kind }) =>
        indicator === "ebs_balance" && kind === "unknown",
    ) &&
    resolveEbsConfiguration(envDbLoadGate).type === "missing"
  ) {
    warnIndicatorFailure({
      failureCause: "ebs_signal_unconfigured",
      now,
      warn,
    });
  }
};

type LoadVerdictSettings = {
  config?: HealthConfig;
  clock?: () => number;
  readEbsSignal?: () => Promise<Signal>;
  warn: IndicatorWarningReporter;
  /**
   * What a reading the database refuses becomes: an unknown verdict, which
   * holds (the default), or a `LoadIndicatorsDeniedError` that ends the work.
   */
  whenDenied?: "hold" | "throw";
};

/** Work whose load no single table describes: it names none and asks none. */
type TableFreeLoad = {
  tableName?: never;
  db?: never;
} & (
  | { tableContention: typeof BACKFILL_TABLE_CONTENTION.ORDINARY_SAVES }
  | { tableContention: typeof BACKFILL_TABLE_CONTENTION.BOUNDED_BATCH }
);

type TableLoad = {
  db: {
    transaction: <Value>(
      work: (tx: Transaction) => Promise<Value>,
      options?: CreateIngestionDbOptions,
    ) => Promise<Value>;
  };
  /** A table `stella_ingestion` may read: the database refuses any other. */
  tableName: string;
  /** How the work contends on `tableName`; `write` when omitted. */
  tableContention?: BackfillTableContention;
};

type DatabaseLoadVerdictReaderOptions = LoadVerdictSettings &
  (TableFreeLoad | TableLoad);

/** Sample current load at read time, even when a scheduled run was claimed earlier. */
export const databaseLoadClock = () => Temporal.Now.instant().epochMilliseconds;

/** The database owns the aggregate indicator boundary; unavailable reads hold. */
export const createDatabaseLoadVerdictReader = ({
  config = loadGateHealthConfig(),
  clock = databaseLoadClock,
  readEbsSignal,
  warn,
  whenDenied = "hold",
  ...load
}: DatabaseLoadVerdictReaderOptions): ((
  options?: CreateIngestionDbOptions,
) => Promise<Verdict>) => {
  const sharedReadEbsSignal =
    readEbsSignal ?? createCachedEbsSignalReader({ clock, config });
  if (
    load.tableContention === BACKFILL_TABLE_CONTENTION.ORDINARY_SAVES ||
    load.tableContention === BACKFILL_TABLE_CONTENTION.BOUNDED_BATCH
  ) {
    return async () => {
      const verdict = combine([
        await sharedReadEbsSignal(),
        busyWindow({ now: clock, config }),
      ]);
      await warnUnconfiguredEbs({ verdict, now: clock(), warn });
      return verdict;
    };
  }
  const {
    db,
    tableName,
    tableContention = BACKFILL_TABLE_CONTENTION.WRITE,
  } = load;
  return async (options?: CreateIngestionDbOptions) => {
    // Pooled reads own their operation budget; concurrent callers cannot replace
    // one another's schema-lane deadline or abort signal.
    const indicators = createBoundedIndicatorQuery({
      runInTransaction: async (work) => await db.transaction(work, options),
      transactionQuery: (tx: Transaction) => drizzleQuery(tx),
      readTimeoutMs: config.readTimeoutMs,
    });
    const result = await Result.tryPromise(async () => {
      const snapshotRead = indicators.query(
        `SELECT transaction_age_ms AS "ageMs", vacuum_active AS active,
          pg_catalog.to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "observedAt"
         FROM public.stella_database_load_indicators($1::regclass)`,
        [tableName.includes(".") ? tableName : `public.${tableName}`],
      );
      const snapshot = await snapshotRead;
      const row = snapshot.at(0);
      if (
        !isRecord(row) ||
        typeof row["ageMs"] !== "number" ||
        typeof row["active"] !== "boolean" ||
        typeof row["observedAt"] !== "string"
      ) {
        warnIndicatorFailure({
          failureCause: "read_error",
          now: clock(),
          warn,
        });
        return {
          kind: "unknown",
          signals: [
            {
              indicator: "long_transaction",
              kind: "unknown",
              value: null,
              threshold: null,
              observedAt: null,
              reason: "Database indicators are unavailable",
            },
          ],
        } as const satisfies Verdict;
      }
      const read = createVerdictReader({
        query: async () => await snapshotRead,
        tableName,
        tableContention,
        clock,
        config,
        sharedReadEbsSignal,
      });
      const verdict = await read();
      await warnUnconfiguredEbs({ verdict, now: clock(), warn });
      return await admitCaseLawPopulationMaintenance({
        query: indicators.query,
        warn,
        tableName,
        tableContention,
        clock,
        verdict,
      });
    });
    await indicators.settle();
    if (Result.isError(result)) {
      const sqlState = getPgErrorCode(result.error);
      const failureCause = indicatorFailureCause(result.error);
      warnIndicatorFailure({
        failureCause,
        now: clock(),
        ...(sqlState === undefined ? {} : { sqlState }),
        warn,
      });
      if (whenDenied === "throw" && isDeniedIndicatorCause(failureCause)) {
        throw new LoadIndicatorsDeniedError({
          message: `The database refused the load reading of ${tableName} (${failureCause}): ${innermostMessage(result.error)}`,
          failureCause,
          cause: result.error,
        });
      }
      return {
        kind: "unknown",
        signals: [
          {
            indicator: "long_transaction",
            kind: "unknown",
            value: null,
            threshold: null,
            observedAt: null,
            reason: "Database indicators are unavailable",
          },
        ],
      } as const satisfies Verdict;
    }
    return result.value;
  };
};

/** The runtime's batch bounds always admit its initial size. */
const sizedRuntimeConfig = ({
  config = loadGateHealthConfig(),
  initialSize,
}: Pick<RuntimeOptions, "config" | "initialSize">): HealthConfig => ({
  ...config,
  minSize: Math.min(initialSize, config.minSize),
  maxSize: Math.max(initialSize, config.maxSize),
});

/**
 * Which transaction slot script work takes. A backfill yields to every other
 * kind at its next batch boundary. A refresh is periodic work whose readers
 * hold its output to a freshness bound: backfills yield to it when they next
 * ask for the slot, and it waits at most `waitMs` for the work lock. Work
 * that does not ask again within that wait holds that one run; the next run
 * registers again.
 */
type ScriptSlotPriority =
  { kind: "backfill" } | { kind: "refresh"; waitMs: number };

/** How often a refresh tries the work lock while a backfill batch ends. */
const REFRESH_SLOT_POLL_MS = 50;

const transactionSlotSession = (tx: Transaction): HeavyWorkSession => ({
  query: async (statement, parameters) =>
    (await drizzleQuery(tx)(statement, parameters)).map((row) => {
      if (!isRecord(row) || typeof row["acquired"] !== "boolean") {
        return panic("Invalid advisory lock response");
      }
      return { acquired: row["acquired"] };
    }),
});

const tryAcquireScriptTransactionSlot = async (
  tx: Transaction,
  priority: ScriptSlotPriority,
  clock: () => number,
) => {
  switch (priority.kind) {
    case "backfill":
      return await tryAcquireBackfillTransactionSlot(
        transactionSlotSession(tx),
      );
    case "refresh":
      return await tryAcquireRefreshTransactionSlot(
        transactionSlotSession(tx),
        {
          waitMs: priority.waitMs,
          pollMs: REFRESH_SLOT_POLL_MS,
          sleep: Bun.sleep,
          clock,
        },
      );
    default: {
      priority satisfies never;
      return panic("Unknown script slot priority");
    }
  }
};

type InjectedSlot = DatabaseRuntimeOptions<Transaction>["slot"];

const sharedScriptSlot = (
  priority: ScriptSlotPriority,
  clock: () => number,
): InjectedSlot => ({
  tryAcquire: async (tx: Transaction) =>
    await tryAcquireScriptTransactionSlot(tx, priority, clock),
  release: () => undefined,
});

/**
 * A script runtime takes the shared transaction slot at a declared priority,
 * or a slot its caller supplies instead; never both, so a supplied slot cannot
 * silently stand in for a declared priority. The priority is required, so
 * work whose output readers hold to a freshness bound never defaults to a
 * backfill's.
 */
type ScriptRuntimeSlot =
  | { slotPriority: ScriptSlotPriority; slot?: undefined }
  | { slot: InjectedSlot; slotPriority?: undefined };

type ScriptRuntimeOptions = RuntimeOptions & {
  db: {
    transaction: IngestionTransactionRunner<Transaction>;
    execute: (statement: SQL) => PromiseLike<unknown>;
  };
} & ScriptRuntimeSlot;

/**
 * Options for a script runtime on a supplied slot: the declared priority is
 * dropped where the slot replaces it, visibly at the call.
 */
export const onSuppliedSlot = <Options extends { slotPriority?: unknown }>(
  options: Options,
  slot: InjectedSlot,
): Omit<Options, "slotPriority"> & { slot: InjectedSlot } => {
  const { slotPriority: _replaced, ...rest } = options;
  return { ...rest, slot };
};

export const createScriptBackfillRuntime = (
  options: ScriptRuntimeOptions,
): ReturnType<typeof createRuntime<Transaction>> => {
  const clock =
    options.clock ?? (() => Temporal.Now.instant().epochMilliseconds);
  const slot: InjectedSlot =
    options.slotPriority === undefined
      ? options.slot
      : sharedScriptSlot(options.slotPriority, clock);
  return createRuntime({
    ...options,
    transactionQuery: (tx: Transaction) => drizzleQuery(tx),
    config: sizedRuntimeConfig(options),
    runInTransaction: options.db.transaction.bind(options.db),
    slot,
    close: async () => await Promise.resolve(),
  });
};

export const createBackfillRuntime = (
  options: RuntimeOptions & {
    connection: Pick<OnlineMigrationConnection, "execute" | "query">;
    /**
     * A session runtime batches as a backfill only; work with a freshness
     * bound runs on the script runtime at refresh priority.
     */
    slotPriority: { kind: "backfill" };
  },
) => {
  const { connection } = options;
  const slot = createHeavyWorkSlot({
    kind: "backfill_batch",
    session: {
      query: async (statement, parameters) =>
        (await connection.query(statement, parameters)).map((row) => {
          if (!isRecord(row) || typeof row["acquired"] !== "boolean") {
            return panic("Invalid advisory lock response");
          }
          return { acquired: row["acquired"] };
        }),
    },
  });
  const runInTransaction: IngestionTransactionRunner<
    Pick<OnlineMigrationConnection, "execute" | "query">
  > = async (work) => {
    const outcome = await runReadCommittedUnit(
      connection,
      async () => await work(connection),
    );
    if (Result.isOk(outcome)) {
      return outcome.value;
    }
    throw outcome.error;
  };
  return createRuntime({
    ...options,
    slot: {
      tryAcquire: async () => {
        const acquisition = await slot.tryAcquire();
        if (acquisition.isErr()) {
          throw acquisition.error.cause;
        }
        return acquisition.value;
      },
      release: slot.release,
    },
    transactionQuery: (
      tx: Pick<OnlineMigrationConnection, "execute" | "query">,
    ) => tx.query,
    config: sizedRuntimeConfig(options),
    runInTransaction,
    close: slot.close,
  });
};
