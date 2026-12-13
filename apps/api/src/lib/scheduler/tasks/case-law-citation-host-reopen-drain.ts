import { Result } from "better-result";
import { setTimeout as sleep } from "node:timers/promises";

import { BackfillStoppedError } from "@stll/db-load-gate/backfill-pass";

import {
  BackfillHeldError,
  BackfillLockWaitError,
  createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import type { Transaction } from "@/api/db/types";
import { loadGateHealthConfig } from "@/api/env-online-index";
import type { SafeId } from "@/api/lib/branded-types";
import { loadCitationCourtWeightEntries } from "@/api/lib/case-law/citation-authority";
import type { CitationHostReopenFailure } from "@/api/lib/case-law/citation-host-reopen-consts";
import {
  claimNextHostReopen,
  classifyHostReopenFailure,
  drainHostReopenPage,
  recordHostReopenFailure,
  releaseHostReopenClaim,
} from "@/api/lib/case-law/citation-host-reopen-drain";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { errorTag } from "@/api/lib/errors/error-tag";
import { isPgError, PG_ERROR, pgErrorFields } from "@/api/lib/pg-error";
import {
  logSchedulerBackfillStatus,
  SCHEDULER_BACKFILL_IDS,
  type SchedulerBackfillId,
} from "@/api/lib/scheduler/backfill-config";
import {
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
 * repeated timeout at the minimum records a failure and ends the pass.
 */
const REOPEN_PAGE = { initial: 200, min: 1, max: 1000 } as const;
const STATEMENT_TIMEOUTS_BEFORE_FAILURE = 3;

/** The failure a runtime error wraps, when it wraps one. */
const underlyingCause = (cause: unknown): unknown =>
  isRecord(cause) && "cause" in cause && cause["cause"] !== undefined
    ? cause["cause"]
    : cause;

export type CitationReopenDrainOptions = {
  createRuntime?: typeof createScriptBackfillRuntime;
  clock?: () => number;
};

type AppliedPage = {
  type: "paged";
  reopened: number;
  settled: number;
  drained: boolean;
};

type ReopenPage = AppliedPage | { type: "busy" } | { type: "gone" };
type DrainPage<Claim> = (
  tx: Transaction,
  claim: Claim,
  options: { size: number },
) => Promise<ReopenPage>;
type ReopenDrain<Claim> = {
  name: SchedulerBackfillId;
  kind: "host" | "key";
  claim: (tx: Transaction) => Promise<Claim | null>;
  indexHeld?: (tx: Transaction) => Promise<boolean>;
  release: (tx: Transaction, claim: Claim) => Promise<unknown>;
  recordFailure: (
    tx: Transaction,
    claim: Claim,
    failure: CitationHostReopenFailure,
  ) => Promise<unknown>;
  prepareDrain: () => DrainPage<Claim> | Promise<DrainPage<Claim>>;
  audit: (
    tx: Transaction,
    runId: SafeId<"schedulerJobRun">,
    page: AppliedPage | null,
  ) => Promise<unknown>;
  claimFields: (claim: Claim) => Record<string, string>;
};

/** One governed transaction per citation reopen page. */
export const createCitationReopenDrainTask =
  <Claim>(
    drain: ReopenDrain<Claim>,
    {
      createRuntime = createScriptBackfillRuntime,
      clock = () => performance.now(),
    }: CitationReopenDrainOptions = {},
  ): SchedulerTask =>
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
    const drainPage = await drain.prepareDrain();
    const logPrefix = `scheduler.case_law_citation_${drain.kind}_reopen`;
    const fieldPrefix =
      drain.kind === "host"
        ? "caseLawCitationHostReopen"
        : "caseLawCitationKeyReopen";
    const runtime = createRuntime({
      slotPriority: { kind: "backfill" },
      db,
      name: drain.name,
      tableName: "case_law_citations",
      initialSize: REOPEN_PAGE.initial,
      config: {
        ...healthConfig,
        minSize: REOPEN_PAGE.min,
        maxSize: REOPEN_PAGE.max,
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
            // db-await-in-loop: one event claimed per step, at most maxStepsPerRun steps before the deadline; each step's page depends on its claim.
            const claim = await withAggregateTransaction(db, async (tx) => {
              const claimed = await drain.claim(tx);
              return claimed === null && (await drain.indexHeld?.(tx))
                ? ("index-held" as const)
                : claimed;
            });
            if (claim === "index-held") {
              return claim;
            }
            if (claim === null) {
              return "ran" as const;
            }
            const handBack = async () =>
              await withAggregateTransaction(db, async (tx) => {
                await drain.release(tx, claim);
              });
            // The claim can outlast the run. Canceling is not the event's
            // failure: it goes back without an attempt counted.
            if (boundedSignal.aborted) {
              // db-await-in-loop: runs at most once, as the canceled run ends right after it.
              await handBack();
              boundedSignal.throwIfAborted();
            }
            const paged = await Result.tryPromise({
              try: async () =>
                await runtime.step(async ({ tx, size }) => {
                  const page = await drainPage(tx, claim, { size });
                  if (page.type === "paged") {
                    await drain.audit(tx, runId, page);
                  }
                  return { cursor: null, done: false, value: page };
                }),
              catch: (cause: unknown) => cause,
            });
            if (paged.isErr()) {
              if (paged.error instanceof BackfillHeldError) {
                await handBack();
                return "held" as const;
              }
              // The page rolled back whole behind another transaction's
              // lock; the event keeps its place behind the ones not yet
              // stepped, with no attempt counted.
              if (paged.error instanceof BackfillLockWaitError) {
                // db-await-in-loop: hands back this step's one claim before the next step claims again.
                await handBack();
                continue;
              }
              // This event backs off with its attempt counted; the next
              // step takes another.
              const failure = classifyHostReopenFailure(
                underlyingCause(paged.error),
              );
              // db-await-in-loop: records this step's one failed claim before the next step claims again.
              await withAggregateTransaction(db, async (tx) => {
                await drain.recordFailure(tx, claim, failure);
                await drain.audit(tx, runId, null);
              });
              // The queue row records the failure class; the log carries the
              // error's type and SQLSTATE.
              logger.warn(`${logPrefix}_failed`, {
                ...drain.claimFields(claim),
                "error.type": errorTag(paged.error),
                ...pgErrorFields(paged.error),
              });
              if (paged.error instanceof BackfillStoppedError) {
                return "held" as const;
              }
              continue;
            }
            const page = paged.value.value;
            if (page.type === "busy") {
              await handBack();
              return "ran" as const;
            }
            if (page.type === "paged") {
              logger.info(`${logPrefix}_paged`, {
                [`${fieldPrefix}.reopened`]: page.reopened,
                [`${fieldPrefix}.drained`]: page.drained,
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
      logger.info(`${logPrefix}_held`);
      return Result.ok();
    }
    if (outcome.isOk() && outcome.value === "index-held") {
      logger.info(`${logPrefix}_index_held`);
      return Result.ok();
    }
    if (outcome.isErr()) {
      return Result.err(
        new SchedulerTaskFailure({
          message: `Case-law citation ${drain.kind} reopen drain failed`,
          cause: schedulerFailureCause(outcome.error),
        }),
      );
    }
    return Result.ok();
  };

/**
 * Decides the citations of hosts whose write reopened more than its own
 * budget (`case_law_citation_host_reopens`), the host stepped least recently
 * first.
 */
export const createCaseLawCitationHostReopenDrainTask = (
  options?: CitationReopenDrainOptions,
) =>
  createCitationReopenDrainTask(
    {
      name: SCHEDULER_BACKFILL_IDS.citationHostReopens,
      kind: "host",
      claim: claimNextHostReopen,
      release: releaseHostReopenClaim,
      recordFailure: recordHostReopenFailure,
      prepareDrain: async () => {
        const courtWeightEntries = await loadCitationCourtWeightEntries();
        return async (tx, claim, { size }) =>
          await drainHostReopenPage(tx, claim, { size, courtWeightEntries });
      },
      audit: async (tx, runId, page) =>
        await recordSystemAudit(
          tx,
          "system:case-law-citation-host-reopen-drain",
          {
            subject: runId,
            counts: {
              reopenedCitations: page?.reopened ?? 0,
              settledCitations: page?.settled ?? 0,
              drainedHosts: page?.drained ? 1 : 0,
              failedHosts: page === null ? 1 : 0,
            },
          },
        ),
      claimFields: (claim) => ({
        "caseLawCitationHostReopen.host": claim.host,
      }),
    },
    options,
  );

export const drainCaseLawCitationHostReopensTask =
  createCaseLawCitationHostReopenDrainTask();
