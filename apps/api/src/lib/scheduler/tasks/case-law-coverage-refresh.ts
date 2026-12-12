import { Err, panic, Result, TaggedError } from "better-result";
import { eq, sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import type { HealthConfig } from "@stll/db-load-gate/health";

import {
  BACKFILL_TABLE_CONTENTION,
  BackfillHeldError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import { caseLawCoverageSummaries } from "@/api/db/schema";
import { clampSharedPoolTimeout } from "@/api/db/shared-pool-timeout-policy";
import {
  setSharedTransactionLifetime,
  sharedPoolTimeoutPolicy,
  withTightenedSharedStatementTimeout,
} from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { loadGateHealthConfig } from "@/api/env-online-index";
import type { SafeId } from "@/api/lib/branded-types";
import { CASE_LAW_COVERAGE_CURRENT_WITHIN_MS } from "@/api/lib/case-law/coverage-freshness";
import type { CaseLawCoveragePart } from "@/api/lib/case-law/coverage-parts";
import { CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS } from "@/api/lib/case-law/coverage-refresh-interval";
import { caseLawRootHandleUnderCorpusSchemaLane } from "@/api/lib/case-law/maintenance-lane";
import { readNonRedistributableCaseLawSourceIdsQuery } from "@/api/lib/case-law/non-redistributable-sources";
import {
  lockCaseLawCoverageSnapshot,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { WorkDeadlineError } from "@/api/lib/load/work-admission";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import {
  schedulerFailureCause,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

/** The coverage computation answered with a message instead of a catalogue. */
export class CoverageCatalogueUnreadable extends TaggedError(
  "CoverageCatalogueUnreadable",
)<{
  message: string;
  /** Whether every part was read before the answer gave up. */
  complete: boolean;
}> {}

export const REFRESH_CASE_LAW_COVERAGE_TASK =
  "caseLaw.refreshCoverage" as const;

/**
 * One admitted summary refresh per run. A read that fails or outlasts its
 * statement leaves only its own part unread; the rest of the answer is still
 * read and stored, naming the parts it lacks. The one exception is a read of
 * several statements that keeps running past the reads' end: the run's
 * deadline ends it with the whole transaction, and that run stores nothing.
 */
export const CASE_LAW_COVERAGE_REFRESH_STATEMENT_TIMEOUT_MS = 30_000;
/**
 * The longest a run takes, counted from its start: the waits before its
 * transaction, its reads and the summary it stores. Its transaction ends at
 * this deadline (`transaction_timeout`, which counts every statement
 * together), so a run that has not stored its summary by then stores nothing.
 */
export const CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS = 90_000;
/**
 * What a run keeps of its deadline for storing the summary: reads end this
 * long before it. A read's statements each run for at most what was left when
 * the read started, and a read that would start after this point is left
 * unread.
 */
export const CASE_LAW_COVERAGE_REFRESH_STORE_RESERVE_MS = 10_000;
/**
 * How long a refresh transaction keeps trying the corpus schema lane. A run
 * refused by a schema upgrade is held; the next one reads again.
 */
const CASE_LAW_COVERAGE_REFRESH_LANE_WAIT_MS = 5000;
/**
 * A partial answer keeps a complete one only while that one still reads as
 * current when the next run can have landed: the rest of this run, the
 * interval and the whole next run. Kept any longer, the complete answer goes
 * stale before any refresh can replace it.
 */
export const CASE_LAW_COVERAGE_KEEP_COMPLETE_WITHIN_MS =
  CASE_LAW_COVERAGE_CURRENT_WITHIN_MS -
  CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS -
  2 * CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS;
/**
 * How long a run waits for the heavy-work slot. Backfills yield to the
 * refresh when they next ask for the slot; work that does not ask within this
 * wait holds this run, and the next run asks again. The wait is spent from
 * the run's deadline.
 */
const CASE_LAW_COVERAGE_REFRESH_SLOT_WAIT_MS = 10_000;
/**
 * The longest hold a run may record. A hold is recorded once the run has
 * waited, up to its whole length; a statement timeout records it after the
 * run, in a transaction that may first wait for the corpus schema lane. It
 * must still end by the next scheduled start: the interval less the longest
 * run and that lane wait.
 */
export const CASE_LAW_COVERAGE_REFRESH_HOLD_CAP_MS =
  CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS -
  CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS -
  CASE_LAW_COVERAGE_REFRESH_LANE_WAIT_MS;

/**
 * The refresh reads the corpus under shared locks and writes only its own
 * summary row, so it is governed as a reader rather than a corpus writer:
 * the shared IO balance and the configured busy windows hold it at the
 * configured floors, and a hold recorded at the end of even the longest run
 * ends before the next scheduled start, so every run re-reads the load and
 * asks for the slot instead of sitting out a backoff it no longer needs. It
 * still takes the shared heavy-work slot, so it never runs beside a backfill
 * batch, but at refresh priority: backfills yield to it when they next ask
 * for the slot, so one batching back to back cannot keep its figures from
 * landing.
 */
export const caseLawCoverageRefreshConfig = (
  health: HealthConfig = loadGateHealthConfig(),
): HealthConfig => ({
  ...health,
  minSize: 1,
  maxSize: 1,
  batchStatementTimeoutMs: CASE_LAW_COVERAGE_REFRESH_STATEMENT_TIMEOUT_MS,
  holdBackoffCapMs: CASE_LAW_COVERAGE_REFRESH_HOLD_CAP_MS,
});

type CoverageRefreshOutcome =
  | { type: "stored"; generatedAt: string; unreadParts: readonly string[] }
  /** A partial answer never displaces a complete one that is still current. */
  | { type: "kept-current-complete"; unreadParts: readonly string[] };

type CoverageRefreshBatch = {
  cursor: null;
  done: boolean;
  value: Result<CoverageRefreshOutcome, SchedulerTaskFailure>;
};

/**
 * Maintenance reads use the root transaction already held by the refresh,
 * each in its own savepoint: a read that fails rejects, and the transaction
 * stays usable for the reads after it.
 */
type CoverageRefreshReadDb = <T>(
  read: (tx: Pick<Transaction, "execute" | "select">) => Promise<T>,
) => Promise<T>;

type CoverageRefreshOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  /** The clock the run's deadline is counted on; tests move it by hand. */
  clock?: () => number;
  /** Test seam: how a refused corpus schema lane try waits before the next. */
  laneSleep?: (ms: number) => Promise<void>;
  compute: (
    readDb: CoverageRefreshReadDb,
    excludedSourceIds: readonly SafeId<"caseLawSource">[],
  ) => Promise<{
    complete: boolean;
    answer:
      | {
          generatedAt: string;
          unreadParts: readonly CaseLawCoveragePart[];
          countries: readonly unknown[];
        }
      | { message: string };
  }>;
  /**
   * Whether this release's reader can parse a stored answer. A partial answer
   * may only keep a current complete one this release can read.
   */
  storedAnswerReadable: (answer: unknown) => boolean;
};

/** A read the refresh did not start because the reads' end had passed. */
export class CoverageReadDeadlinePassedError extends Error {
  override name = "CoverageReadDeadlinePassedError";
}

/**
 * Runs each read in its own savepoint, one at a time: the connection is
 * shared, and savepoints only nest, so two reads must never interleave. A
 * read that would start at or after `readsEndAt` is refused; one that starts
 * earlier runs each statement for at most what was then left, so a read of
 * one statement ends by `readsEndAt`, and one of several that keeps running
 * past it is ended with the transaction at the run's deadline. The
 * transaction's own statement timeout comes back after each read, so the
 * store runs under it.
 */
const coverageReadQueue = ({
  tx,
  readsEndAt,
  clock,
  signal,
}: {
  tx: Transaction;
  readsEndAt: number;
  clock: () => number;
  signal: AbortSignal;
}): CoverageRefreshReadDb => {
  let tail: Promise<unknown> = Promise.resolve();
  return async <T>(
    read: (tx: Pick<Transaction, "execute" | "select">) => Promise<T>,
  ): Promise<T> => {
    const readInSavepoint = async (): Promise<T> =>
      await withAggregateSavepoint(tx, async (savepoint) => {
        const value = await read(savepoint);
        // Some public readers return a typed failure instead of rejecting;
        // either form rolls back this read alone.
        if (value instanceof Err) {
          return abortTransaction(
            new SchedulerTaskFailure({
              message: "Case-law coverage read failed",
              cause: schedulerFailureCause(value.error),
            }),
          );
        }
        return value;
      });
    const run = async (): Promise<T> => {
      const remainingMs = Math.ceil(readsEndAt - clock());
      if (signal.aborted || remainingMs <= 0) {
        return await Promise.reject(
          new CoverageReadDeadlinePassedError(
            "Coverage read not started: the reads' deadline has passed",
          ),
        );
      }
      return await withTightenedSharedStatementTimeout(
        tx,
        remainingMs,
        readInSavepoint,
      );
    };
    // The next read waits for this one to settle either way; its failure is
    // this caller's to handle, not the queue's.
    const next = tail.then(run);
    tail = Promise.allSettled([next]);
    return await next;
  };
};

export const createCaseLawCoverageRefreshTask =
  ({
    createRuntime = createScriptBackfillRuntime,
    // A monotonic clock: the deadline is a duration, never a calendar time.
    clock = () => performance.now(),
    laneSleep,
    compute,
    storedAnswerReadable,
  }: CoverageRefreshOptions): SchedulerTask =>
  async ({ db, logger, runId, signal }) => {
    signal.throwIfAborted();
    // One deadline for the whole run, counted from here: the waits before the
    // transaction spend it too.
    const runEndsAt = clock() + CASE_LAW_COVERAGE_REFRESH_RUN_MAX_MS;
    const runtime = createRuntime({
      // One transaction reads the corpus for up to the run's deadline, so it
      // holds the corpus schema lane shared (see `db/corpus-schema-lane.ts`):
      // an upgrade drains it before its DDL instead of queueing behind it.
      db: caseLawRootHandleUnderCorpusSchemaLane(db, {
        signal,
        laneWaitMs: CASE_LAW_COVERAGE_REFRESH_LANE_WAIT_MS,
        ...(laneSleep === undefined ? {} : { sleep: laneSleep }),
      }),
      name: SCHEDULER_BACKFILL_IDS.coverage,
      tableName: "case_law_decisions",
      tableContention: BACKFILL_TABLE_CONTENTION.SHARED_READ,
      initialSize: 1,
      config: caseLawCoverageRefreshConfig(),
      observeStatus: logSchedulerBackfillStatus,
      reporting: "changes",
      statementTimeoutPolicy: "fail",
      slotPriority: {
        kind: "refresh",
        waitMs: CASE_LAW_COVERAGE_REFRESH_SLOT_WAIT_MS,
      },
    });
    const settled = await Result.tryPromise({
      try: async () => {
        try {
          return await runtime.step(
            async ({ tx }): Promise<CoverageRefreshBatch> => {
              signal.throwIfAborted();
              const transactionAt = clock();
              // The pool's cap may end the transaction sooner than the run's
              // deadline; the reads plan against whichever comes first.
              const lifetimeMs = clampSharedPoolTimeout(
                Math.max(1, Math.ceil(runEndsAt - transactionAt)),
                sharedPoolTimeoutPolicy,
              );
              if (lifetimeMs <= CASE_LAW_COVERAGE_REFRESH_STORE_RESERVE_MS) {
                return {
                  cursor: null,
                  done: false,
                  value: Result.err(
                    new SchedulerTaskFailure({
                      message:
                        "Coverage refresh spent its deadline before reading",
                      cause: new WorkDeadlineError({
                        message: `Coverage refresh had ${String(lifetimeMs)} ms left, within its store reserve`,
                      }),
                    }),
                  ),
                };
              }
              // The server ends the transaction at the run's deadline, within
              // a statement or between two: the reads, the store and the
              // commit all fall inside it, however many statements a read
              // runs. Reads end earlier, so the store keeps its reserve.
              await setSharedTransactionLifetime(tx, lifetimeMs);
              const readsEndAt =
                transactionAt +
                lifetimeMs -
                CASE_LAW_COVERAGE_REFRESH_STORE_RESERVE_MS;
              await lockCaseLawCoverageSnapshot(tx);
              const policy =
                await readNonRedistributableCaseLawSourceIdsQuery(tx);
              const { answer, complete } = await compute(
                coverageReadQueue({ tx, readsEndAt, clock, signal }),
                policy,
              );
              // Shutdown still abandons the run; reads past their deadline
              // only left parts unread, which the answer names.
              signal.throwIfAborted();
              if ("message" in answer) {
                return {
                  cursor: null,
                  done: false,
                  value: Result.err(
                    new SchedulerTaskFailure({
                      message: "Coverage refresh could not read the catalogue",
                      cause: new CoverageCatalogueUnreadable({
                        message: answer.message,
                        complete,
                      }),
                    }),
                  ),
                };
              }
              // A partial answer may only keep a current complete one this
              // release can read; one it cannot read is replaced outright.
              const keepsReadableComplete =
                !complete &&
                (
                  await tx
                    .select({ answer: caseLawCoverageSummaries.answer })
                    .from(caseLawCoverageSummaries)
                    .where(eq(caseLawCoverageSummaries.key, "current"))
                    .limit(1)
                ).every(({ answer: stored }) => storedAnswerReadable(stored));
              const summary = {
                key: "current",
                sourcePolicy: JSON.stringify(policy.toSorted(compareCodeUnit)),
                answer,
                generatedAt: new Date(answer.generatedAt),
              };
              const stored = await tx
                .insert(caseLawCoverageSummaries)
                .values(summary)
                .onConflictDoUpdate({
                  target: caseLawCoverageSummaries.key,
                  set: summary,
                  // A partial answer replaces a partial one, or a complete
                  // one that would go stale before the next run can land;
                  // never a complete one that stays current until then. A
                  // summary stored before unread parts were named was stored
                  // complete.
                  ...(!keepsReadableComplete
                    ? {}
                    : {
                        setWhere: sql`coalesce(jsonb_array_length(${caseLawCoverageSummaries.answer} -> 'unreadParts'), 0) > 0 OR ${caseLawCoverageSummaries.generatedAt} < excluded.generated_at - make_interval(secs => ${CASE_LAW_COVERAGE_KEEP_COMPLETE_WITHIN_MS / 1000})`,
                      }),
                })
                .returning({ key: caseLawCoverageSummaries.key });
              if (stored.length === 0) {
                return {
                  cursor: null,
                  done: true,
                  value: Result.ok({
                    type: "kept-current-complete",
                    unreadParts: answer.unreadParts,
                  }),
                };
              }
              await recordSystemAudit(tx, "system:case-law-coverage-refresh", {
                subject: runId,
                counts: {
                  summaries: 1,
                  countries: answer.countries.length,
                  unreadParts: answer.unreadParts.length,
                },
              });
              return {
                cursor: null,
                done: true,
                value: Result.ok({
                  type: "stored",
                  generatedAt: answer.generatedAt,
                  unreadParts: answer.unreadParts,
                }),
              };
            },
          );
        } finally {
          await runtime.close();
        }
      },
      catch: (cause: unknown) => cause,
    });
    if (settled.isErr()) {
      if (settled.error instanceof BackfillHeldError) {
        logger.info("scheduler.case_law_coverage_held");
        return undefined;
      }
      if (CorpusSchemaLaneUnavailableError.is(settled.error)) {
        logger.info("scheduler.case_law_coverage_yielded");
        return undefined;
      }
      return Result.err(
        new SchedulerTaskFailure({
          message: "Case-law coverage refresh failed",
          cause: schedulerFailureCause(settled.error),
        }),
      );
    }
    if (settled.value.value.isErr()) {
      return Result.err(settled.value.value.error);
    }
    const outcome = settled.value.value.value;
    switch (outcome.type) {
      case "stored":
        logger.info("scheduler.case_law_coverage_refreshed", {
          "caseLawCoverage.generatedAt": outcome.generatedAt,
          "caseLawCoverage.unreadParts": outcome.unreadParts.join(","),
        });
        return undefined;
      case "kept-current-complete":
        logger.info("scheduler.case_law_coverage_partial_not_stored", {
          "caseLawCoverage.unreadParts": outcome.unreadParts.join(","),
        });
        return undefined;
      default:
        outcome satisfies never;
        return panic(`Unhandled coverage refresh outcome: ${String(outcome)}`);
    }
  };

/** Removal retires the cached answer before its next governed refresh. */
export const invalidateCaseLawCoverageSummaryTx = async (
  tx: Transaction,
): Promise<void> => {
  // audit: skip — coverage invalidation belongs to the canonical removal audit.
  await tx.delete(caseLawCoverageSummaries).where(sql`true`);
};
