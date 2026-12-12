/**
 * The governed delete walk the corpus retention tasks share: each run takes a
 * backfill slot, deletes one page at a time as the ingestion role (the only
 * role granted the delete), lets the load governor size and pace the pages,
 * and stops at its budget, on a contended or yielded page, or when the task
 * says the walk is done for now.
 */
import { Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BackfillHeldError,
  type createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { isPgError, PG_ERROR, pgCancellation } from "@/api/lib/pg-error";
import type { PgCancellation } from "@/api/lib/pg-error";
import {
  logSchedulerBackfillStatus,
  schedulerBackfillConfig,
} from "@/api/lib/scheduler/backfill-config";
import {
  schedulerFailureCause,
  type SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";

const RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded page.
const BATCH_START_RESERVE_MS = 10_000;
const BATCH_STATEMENT_TIMEOUT_MS = 5000;
const BATCH_LOCK_TIMEOUT_MS = 1000;
// Allow roughly 30 minutes at the normal cadence while shrinking and retrying.
const MAX_CONSECUTIVE_DELETE_TIMEOUTS = 30;

/**
 * A page that did not run. `contended`: a lock it needed stayed held past the
 * lock timeout; nothing was deleted and the next run takes the same page.
 * `yielded`: the corpus schema lane stayed held for the page's lane budget.
 */
type IngestionPageStall = { type: "contended" } | { type: "yielded" };

type IngestionDeletePageOptions<Value, Canceled> = {
  ingestionDb: IngestionScopedDb;
  /** Bounds the wait for the corpus schema lane, not only the work after it. */
  signal: AbortSignal;
  laneWaitMs: number;
  /**
   * The page's delete and its audit record, in the page's transaction. Only
   * the delete runs through `deleting`: a canceled delete is the page's to
   * shrink and defer, while any other statement that times out fails the run.
   */
  work: (
    tx: Transaction,
    deleting: <Deleted>(run: () => Promise<Deleted>) => Promise<Deleted>,
  ) => Promise<Value>;
  /** Wrap a canceled delete so its timeout reaches the backfill runtime. */
  canceled: (reason: PgCancellation, cause: unknown) => Canceled;
  isTimeout: (cause: unknown) => cause is Canceled;
  failureMessage: string;
};

/**
 * Run one page as the ingestion role under the walk's statement and lock
 * timeouts. A delete statement timeout comes back as the task's canceled
 * error so the runtime can shrink the next page and defer the run.
 */
export const runIngestionDeletePage = async <Value, Canceled>({
  ingestionDb,
  signal,
  laneWaitMs,
  work,
  canceled,
  isTimeout,
  failureMessage,
}: IngestionDeletePageOptions<Value, Canceled>): Promise<
  Result<
    ({ type: "deleted" } & { value: Value }) | IngestionPageStall,
    SchedulerTaskFailure | Canceled
  >
> => {
  const deleting = async <Deleted>(
    run: () => Promise<Deleted>,
  ): Promise<Deleted> => {
    const deleted = await Result.tryPromise({
      try: run,
      catch: (cause: unknown) => {
        const reason = pgCancellation(cause) ?? null;
        return reason === null ? cause : canceled(reason, cause);
      },
    });
    return deleted.isErr() ? abortTransaction(deleted.error) : deleted.value;
  };
  const ran = await Result.tryPromise({
    try: async () =>
      await ingestionDb(
        async (tx) => {
          await setSharedTransactionTimeouts(tx, {
            statementTimeoutMs: BATCH_STATEMENT_TIMEOUT_MS,
            lockTimeoutMs: BATCH_LOCK_TIMEOUT_MS,
          });
          return await work(tx, deleting);
        },
        { signal, laneWaitMs },
      ),
    catch: (cause: unknown) => cause,
  });
  if (ran.isOk()) {
    return Result.ok({ type: "deleted", value: ran.value } as const);
  }
  if (isTimeout(ran.error)) {
    return Result.err(ran.error);
  }
  if (CorpusSchemaLaneUnavailableError.is(ran.error)) {
    return Result.ok({ type: "yielded" } as const);
  }
  return isPgError(ran.error, PG_ERROR.LOCK_NOT_AVAILABLE)
    ? Result.ok({ type: "contended" } as const)
    : Result.err(
        new SchedulerTaskFailure({
          message: failureMessage,
          cause: schedulerFailureCause(ran.error),
        }),
      );
};

/** What one step of the walk did: moved the cursor, or stalled. */
type WalkPage<Value> =
  { type: "stepped"; cursor: string | null; value: Value } | IngestionPageStall;

type IngestionDeleteWalkOptions<Value> = {
  createRuntime: typeof createScriptBackfillRuntime;
  /** The backfill state the walk's cursor lives in. */
  name: string;
  tableName: string;
  initialSize: number;
  maxSize: number;
  isStatementTimeout: (cause: unknown) => boolean;
  /** Names the walk in its errors, as in "<label> failed". */
  label: string;
  /** One page at `cursor`, at most `size` units, within `laneWaitMs`. */
  page: (input: {
    size: number;
    cursor: string | null;
    laneWaitMs: number;
    signal: AbortSignal;
  }) => Promise<Result<WalkPage<Value>, unknown>>;
  /** Log the step; true stops the run (the walk is done for now). */
  stepped: (value: Value) => boolean;
  /** Log a run that stopped on a stalled page. */
  stalled: (stall: IngestionPageStall["type"]) => void;
  /** Log a run the load governor held. */
  held: () => void;
};

export const runIngestionDeleteWalk = async <Value>(
  { db, signal, scheduleContinuation, dueAt }: SchedulerTaskContext,
  {
    createRuntime,
    name,
    tableName,
    initialSize,
    maxSize,
    isStatementTimeout,
    label,
    page,
    stepped,
    stalled,
    held,
  }: IngestionDeleteWalkOptions<Value>,
): Promise<Result<void, SchedulerTaskFailure>> => {
  const clock = (): number => Bun.nanoseconds() / 1_000_000;
  const deadline = clock() + RUN_BUDGET_MS;
  signal.throwIfAborted();
  const boundedSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(RUN_BUDGET_MS),
  ]);
  const healthConfig = schedulerBackfillConfig();
  const maxBatchesPerRun = RUN_BUDGET_MS / healthConfig.minSleepMs;
  const stalls = {
    contended: new Error(`${label} contended`),
    yielded: new Error(`${label} yielded`),
  } as const;
  const runtime = createRuntime({
    db,
    slotPriority: { kind: "backfill" },
    name,
    tableName,
    initialSize,
    config: {
      ...healthConfig,
      minSize: 1,
      maxSize,
      batchStatementTimeoutMs: BATCH_STATEMENT_TIMEOUT_MS,
      batchLockTimeoutMs: BATCH_LOCK_TIMEOUT_MS,
    },
    observeStatus: logSchedulerBackfillStatus,
    reporting: "changes",
    statementTimeoutPolicy: {
      maxConsecutive: MAX_CONSECUTIVE_DELETE_TIMEOUTS,
      isStatementTimeout,
    },
  });
  const outcome = await Result.tryPromise({
    try: async (): Promise<Result<void, SchedulerTaskFailure>> => {
      try {
        for (let batch = 0; batch < maxBatchesPerRun; batch += 1) {
          if (clock() + BATCH_START_RESERVE_MS >= deadline) {
            scheduleContinuation(dueAt.claimedAtDate());
            return Result.ok();
          }
          boundedSignal.throwIfAborted();
          const result = await runtime.step(
            async ({
              size,
              cursor,
            }): Promise<{
              cursor: string | null;
              done: boolean;
              value: Value;
            }> => {
              boundedSignal.throwIfAborted();
              const ran = await page({
                size,
                cursor,
                signal: boundedSignal,
                // The lane wait ends before the run budget, leaving room for
                // the bounded delete once the lane is granted.
                laneWaitMs: Math.max(
                  0,
                  Math.floor(deadline - clock() - BATCH_STATEMENT_TIMEOUT_MS),
                ),
              });
              if (ran.isErr()) {
                return abortTransaction(ran.error);
              }
              if (ran.value.type !== "stepped") {
                return abortTransaction(stalls[ran.value.type]);
              }
              // A page never reports the walk done: that would reset the
              // cursor to the start at once.
              return {
                cursor: ran.value.cursor,
                done: false,
                value: ran.value.value,
              };
            },
          );
          if (stepped(result.value)) {
            return Result.ok();
          }
          if (clock() + result.sleepMs + BATCH_START_RESERVE_MS >= deadline) {
            scheduleContinuation(dueAt.claimedAtDate());
            return Result.ok();
          }
          await sleep(result.sleepMs, undefined, { signal: boundedSignal });
        }
        scheduleContinuation(dueAt.claimedAtDate());
        return Result.ok();
      } finally {
        await runtime.close();
      }
    },
    catch: (cause: unknown) => cause,
  });
  if (outcome.isOk()) {
    return outcome.value;
  }
  if (outcome.error === stalls.contended || outcome.error === stalls.yielded) {
    stalled(outcome.error === stalls.contended ? "contended" : "yielded");
    return Result.ok();
  }
  if (outcome.error instanceof SchedulerTaskFailure) {
    return Result.err(outcome.error);
  }
  if (outcome.error instanceof BackfillHeldError) {
    held();
    return Result.ok();
  }
  return Result.err(
    new SchedulerTaskFailure({
      message: `${label} failed`,
      cause: schedulerFailureCause(outcome.error),
    }),
  );
};
