import { Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BackfillHeldError,
  BackfillLockWaitError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { loadGateHealthConfig } from "@/api/env-online-index";
import { loadCitationCourtWeightEntries } from "@/api/lib/case-law/citation-authority";
import {
  claimNextHostReopen,
  classifyHostReopenFailure,
  drainHostReopenPage,
  recordHostReopenFailure,
  releaseHostReopenClaim,
} from "@/api/lib/case-law/citation-host-reopen-drain";
import type { ClaimedHostReopen } from "@/api/lib/case-law/citation-host-reopen-drain";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { errorTag } from "@/api/lib/errors/error-tag";
import { isPgError, PG_ERROR, pgErrorFields } from "@/api/lib/pg-error";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import {
  type SchedulerDb,
  schedulerFailureCause,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

export const DRAIN_CASE_LAW_CITATION_HOST_REOPENS_TASK =
  "caseLaw.drainCitationHostReopens" as const;

const RUN_BUDGET_MS = 45_000;
// Leave room for a governed indicator read and one bounded write transaction.
const BATCH_START_RESERVE_MS = 15_000;
/**
 * Citations per page. A timed-out page shrinks it, down to one citation; a
 * host whose page still times out after that many tries is recorded as failed
 * and backs off while the others go on.
 */
const HOST_REOPEN_PAGE = { initial: 200, min: 1, max: 1000 } as const;
const STATEMENT_TIMEOUTS_BEFORE_FAILURE = 3;

/** The failure a runtime error wraps, when it wraps one. */
const underlyingCause = (cause: unknown): unknown =>
  isRecord(cause) && "cause" in cause && cause["cause"] !== undefined
    ? cause["cause"]
    : cause;

type HostReopenDrainOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  clock?: () => number;
};

const handBack = async (db: SchedulerDb, claim: ClaimedHostReopen) => {
  await withAggregateTransaction(db, async (tx) => {
    await releaseHostReopenClaim(tx, claim);
  });
};

/**
 * Decides, in governed pages, the citations of hosts whose write reopened
 * more than its own budget (`case_law_citation_host_reopens`), one host per
 * step, the host stepped least recently first.
 */
export const createCaseLawCitationHostReopenDrainTask =
  ({
    createRuntime = createScriptBackfillRuntime,
    clock = () => performance.now(),
  }: HostReopenDrainOptions = {}): SchedulerTask =>
  async ({
    db,
    logger,
    runId,
    signal,
    scheduleContinuation,
    dueAt,
  }): Promise<Result<void, SchedulerTaskFailure>> => {
    const deadline = clock() + RUN_BUDGET_MS;
    signal.throwIfAborted();
    const boundedSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(RUN_BUDGET_MS),
    ]);
    const healthConfig = loadGateHealthConfig();
    const maxStepsPerRun = RUN_BUDGET_MS / healthConfig.minSleepMs;
    const courtWeightEntries = await loadCitationCourtWeightEntries();
    const runtime = createRuntime({
      slotPriority: { kind: "backfill" },
      db,
      name: SCHEDULER_BACKFILL_IDS.citationHostReopens,
      tableName: "case_law_citations",
      initialSize: HOST_REOPEN_PAGE.initial,
      config: {
        ...healthConfig,
        minSize: HOST_REOPEN_PAGE.min,
        maxSize: HOST_REOPEN_PAGE.max,
        batchStatementTimeoutMs: 10_000,
        batchLockTimeoutMs: 1000,
      },
      observeStatus: logSchedulerBackfillStatus,
      reporting: "changes",
      statementTimeoutPolicy: {
        maxConsecutive: STATEMENT_TIMEOUTS_BEFORE_FAILURE,
        isStatementTimeout: (cause) =>
          isPgError(cause, PG_ERROR.QUERY_CANCELED),
      },
    });
    const outcome = await Result.tryPromise({
      try: async () => {
        try {
          // Pages start only once a host is claimed; the checkpoint exists
          // from the first run, so the heartbeat reports an empty queue as
          // runnable rather than as a missing checkpoint.
          await runtime.seed();
          for (let step = 0; step < maxStepsPerRun; step += 1) {
            if (clock() + BATCH_START_RESERVE_MS >= deadline) {
              scheduleContinuation(dueAt.claimedAtDate());
              return "ran" as const;
            }
            boundedSignal.throwIfAborted();
            // db-await-in-loop: one host claimed per step, at most maxStepsPerRun steps before the deadline; each step's page depends on its claim.
            const claim = await withAggregateTransaction(
              db,
              async (tx) => await claimNextHostReopen(tx),
            );
            if (claim === null) {
              return "ran" as const;
            }
            const paged = await Result.tryPromise({
              try: async () =>
                await runtime.step(async ({ tx, size }) => {
                  const page = await drainHostReopenPage(tx, claim, {
                    size,
                    courtWeightEntries,
                  });
                  if (page.type === "paged") {
                    await recordSystemAudit(
                      tx,
                      "system:case-law-citation-host-reopen-drain",
                      {
                        subject: runId,
                        counts: {
                          reopenedCitations: page.reopened,
                          settledCitations: page.settled,
                          drainedHosts: page.drained ? 1 : 0,
                          failedHosts: 0,
                        },
                      },
                    );
                  }
                  return { cursor: null, done: false, value: page };
                }),
              catch: (cause: unknown) => cause,
            });
            if (paged.isErr()) {
              if (paged.error instanceof BackfillHeldError) {
                await handBack(db, claim);
                return "held" as const;
              }
              // The page rolled back whole behind another transaction's
              // lock; the host keeps its place behind the ones not yet
              // stepped, with no attempt counted.
              if (paged.error instanceof BackfillLockWaitError) {
                // db-await-in-loop: hands back this step's one claim before the next step claims again.
                await handBack(db, claim);
                continue;
              }
              // This host backs off with its attempt counted; the next
              // step takes another.
              const failure = classifyHostReopenFailure(
                underlyingCause(paged.error),
              );
              // db-await-in-loop: records this step's one failed claim before the next step claims again.
              await withAggregateTransaction(db, async (tx) => {
                await recordHostReopenFailure(tx, claim, failure);
                await recordSystemAudit(
                  tx,
                  "system:case-law-citation-host-reopen-drain",
                  {
                    subject: runId,
                    counts: {
                      reopenedCitations: 0,
                      settledCitations: 0,
                      drainedHosts: 0,
                      failedHosts: 1,
                    },
                  },
                );
              });
              // The queue row records the failure class; the log carries the
              // error's type and SQLSTATE.
              logger.warn("scheduler.case_law_citation_host_reopen_failed", {
                "caseLawCitationHostReopen.host": claim.host,
                "error.type": errorTag(paged.error),
                ...pgErrorFields(paged.error),
              });
              continue;
            }
            const page = paged.value.value;
            if (page.type === "busy") {
              await handBack(db, claim);
              return "ran" as const;
            }
            if (page.type === "paged") {
              logger.info("scheduler.case_law_citation_host_reopen_paged", {
                "caseLawCitationHostReopen.reopened": page.reopened,
                "caseLawCitationHostReopen.drained": page.drained,
              });
            }
            const { sleepMs } = paged.value;
            if (clock() + sleepMs + BATCH_START_RESERVE_MS >= deadline) {
              scheduleContinuation(dueAt.claimedAtDate());
              return "ran" as const;
            }
            await sleep(sleepMs, undefined, { signal: boundedSignal });
          }
          scheduleContinuation(dueAt.claimedAtDate());
          return "ran" as const;
        } finally {
          await runtime.close();
        }
      },
      catch: (cause: unknown) => cause,
    });
    if (
      (outcome.isOk() && outcome.value === "held") ||
      (outcome.isErr() && outcome.error instanceof BackfillHeldError)
    ) {
      logger.info("scheduler.case_law_citation_host_reopen_held");
      return Result.ok();
    }
    if (outcome.isErr()) {
      return Result.err(
        new SchedulerTaskFailure({
          message: "Case-law citation host reopen drain failed",
          cause: schedulerFailureCause(outcome.error),
        }),
      );
    }
    return Result.ok();
  };

export const drainCaseLawCitationHostReopensTask =
  createCaseLawCitationHostReopenDrainTask();
