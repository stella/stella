import { panic, Result, TaggedError } from "better-result";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
  caseLawIndexJobs,
  caseLawSearchDocuments,
  schedulerJobs,
} from "@/api/db/schema";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { queueCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import {
  lockCaseLawDecisionRowsForRemoval,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { errorTag } from "@/api/lib/errors/error-tag";
import {
  cancelCaseLawCorpusUploadIntents,
  enqueueStoredCaseLawCorpusKeyCleanupsTx,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  lockCaseLawProjectabilitySourcesTx,
  projectCaseLawDecisionsTx,
} from "@/api/lib/legal-search/corpus-projectability-write";
import { isLockWaitRefusal, isPgStatementTimeout } from "@/api/lib/pg-error";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";
import type { RedactionTombstoneBackfillProgress } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";
import {
  type SchedulerTaskContext,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";

/**
 * Named apart from the task that stored a cursor alone, so a build that has
 * only that one cannot run this job and drop what the progress now holds.
 */
export const BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK =
  "caseLaw.backfillRedactionTombstonePages" as const;

export const REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS = 30_000;

/** Runs a held lock may turn away at one cursor before the job stops. */
const LOCK_TIMEOUTS_TO_STOP = 5;
/** The wait after the first of them; each further one waits twice as long. */
const LOCK_TIMEOUT_BACKOFF_MS = 2 * 60_000;

/**
 * The run that stops the job on locks: recorded as a failed run, so the job's
 * last error names it.
 */
class RedactionBackfillLockTimeout extends TaggedError(
  "RedactionBackfillLockTimeout",
)<{
  message: string;
  cause: unknown;
}> {}

const lockTimeoutFailure = (cause: unknown) =>
  new SchedulerTaskFailure({
    message: "Redaction tombstone backfill stopped on lock timeouts",
    cause: new RedactionBackfillLockTimeout({
      message: `${LOCK_TIMEOUTS_TO_STOP} runs met a held lock at one cursor; the job continues from its cursor once enabled again`,
      cause,
    }),
  });

const extendRepairedDecisions = async (
  tx: Transaction,
  rows: readonly { id: SafeId<"caseLawDecision"> }[],
  offset = 0,
): Promise<void> => {
  const row = rows.at(offset);
  if (row === undefined) {
    return;
  }
  await runDecisionWriteExtension(tx, row.id);
  await extendRepairedDecisions(tx, rows, offset + 1);
};

const decisionIdSchema = v.pipe(v.string(), v.uuid());

const progressSchema = v.object({
  cursor: v.optional(v.nullable(decisionIdSchema), null),
  pageSize: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE),
    ),
    REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE,
  ),
  carried: v.optional(
    v.pipe(
      v.array(decisionIdSchema),
      v.maxLength(REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE),
    ),
    [],
  ),
  parked: v.optional(
    v.array(
      v.object({
        decisionId: decisionIdSchema,
        reason: v.literal("statement-timeout"),
      }),
    ),
    [],
  ),
  lockTimeouts: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(LOCK_TIMEOUTS_TO_STOP),
    ),
    0,
  ),
}) satisfies v.GenericSchema<unknown, RedactionTombstoneBackfillProgress>;

/** The next audited decisions after the cursor, in id order. */
const auditedPageTx = async (
  tx: Pick<Transaction, "selectDistinct">,
  { cursor, pageSize }: RedactionTombstoneBackfillProgress,
): Promise<SafeId<"caseLawDecision">[]> =>
  (
    await tx
      .selectDistinct({ decisionId: caseLawIndexJobs.decisionId })
      .from(caseLawIndexJobs)
      .where(
        and(
          eq(caseLawIndexJobs.operation, "redact"),
          sql`${caseLawIndexJobs.decisionId} IS NOT NULL`,
          cursor === null
            ? undefined
            : sql`${caseLawIndexJobs.decisionId} > ${cursor}`,
        ),
      )
      .orderBy(caseLawIndexJobs.decisionId)
      .limit(pageSize)
  ).flatMap(({ decisionId }) => (decisionId === null ? [] : [decisionId]));

/** The decisions one run repairs, in id order, and the last of them. */
type BackfillPage = {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  lastDecisionId: SafeId<"caseLawDecision">;
};

type BackfillLease = { jobId: string; leaseToken: string };

/** A page that rolled back, and what turned it away. */
type FailedPage = {
  error: unknown;
  lease: BackfillLease;
  progress: RedactionTombstoneBackfillProgress;
  page: BackfillPage;
};

/** Move the job on, under its lease. */
const saveJobTx = async (
  tx: Pick<Transaction, "update">,
  { jobId, leaseToken }: BackfillLease,
  changes: {
    enabled?: false;
    lastError?: string;
    payload: RedactionTombstoneBackfillProgress;
  },
): Promise<void> => {
  // audit: skip — checkpoints a versioned one-shot repair; scheduler job runs
  // retain the operator trail.
  await tx
    .update(schedulerJobs)
    .set(changes)
    .where(
      and(eq(schedulerJobs.id, jobId), eq(schedulerJobs.lockedBy, leaseToken)),
    );
};

/**
 * After a page ran into the statement timeout and rolled back: the next run
 * takes the first half of its decisions, so one heavy decision cannot hold
 * the graph again and again. A decision that times out alone is parked and
 * passed over, which forgets the lock timeouts before it; a halved page has
 * not moved the cursor, so they still count.
 */
const shrinkPageTx = async (
  tx: Transaction,
  lease: BackfillLease,
  progress: RedactionTombstoneBackfillProgress,
  page: BackfillPage,
) => {
  if (page.decisionIds.length > 1) {
    const pageSize = Math.floor(page.decisionIds.length / 2);
    await saveJobTx(tx, lease, {
      payload: {
        ...progress,
        pageSize,
        carried: page.decisionIds.slice(0, pageSize),
      },
    });
    return { status: "halved" as const, pageSize };
  }
  const decisionId = page.lastDecisionId;
  const parked = { decisionId, reason: "statement-timeout" as const };
  await saveJobTx(tx, lease, {
    payload: {
      cursor: decisionId,
      pageSize: 1,
      carried: [],
      parked: [...progress.parked, parked],
      lockTimeouts: 0,
    },
  });
  return { status: "parked" as const, ...parked };
};

/**
 * After a lock another transaction held turned the page away and it rolled
 * back: the same decisions again later, each time after a longer wait. A
 * smaller page would meet the same lock. The last run allowed stops the job,
 * which reads pending until someone enables it, with its attempts counted
 * anew. The error is written with the stop: a run that loses its lease after
 * this records nothing more.
 */
const countLockTimeoutTx = async (
  tx: Transaction,
  { error, lease, progress, page }: FailedPage,
) => {
  const lockTimeouts = (progress.lockTimeouts % LOCK_TIMEOUTS_TO_STOP) + 1;
  const payload = { ...progress, carried: page.decisionIds, lockTimeouts };
  if (lockTimeouts === LOCK_TIMEOUTS_TO_STOP) {
    const failure = lockTimeoutFailure(error);
    await saveJobTx(tx, lease, {
      enabled: false,
      lastError: errorTag(failure.cause),
      payload,
    });
    return {
      status: "stopped" as const,
      reason: "lock-timeout" as const,
      failure,
    };
  }
  await saveJobTx(tx, lease, { payload });
  return {
    status: "waiting" as const,
    lockTimeouts,
    backoffMs: LOCK_TIMEOUT_BACKOFF_MS * 2 ** (lockTimeouts - 1),
  };
};

/** Record a page that rolled back, by what turned it away. */
const saveFailedPageTx = async (tx: Transaction, failed: FailedPage) => {
  const { error, lease, progress, page } = failed;
  if (isLockWaitRefusal(error)) {
    return await countLockTimeoutTx(tx, failed);
  }
  if (isPgStatementTimeout(error)) {
    return await shrinkPageTx(tx, lease, progress, page);
  }
  return abortTransaction(error);
};

type TaskLogger = SchedulerTaskContext["logger"];

const logBackfilled = (
  logger: TaskLogger,
  { status, repaired }: { status: "complete" | "progress"; repaired: number },
) => {
  logger.info("scheduler.case_law_redaction_tombstones_backfilled", {
    "caseLawRedactionTombstones.repaired": repaired,
    "caseLawRedactionTombstones.status": status,
  });
};

const logFailedPage = (
  logger: TaskLogger,
  outcome: Awaited<ReturnType<typeof saveFailedPageTx>>,
) => {
  switch (outcome.status) {
    case "halved":
      logger.warn("scheduler.case_law_redaction_tombstones_page_halved", {
        "caseLawRedactionTombstones.pageSize": outcome.pageSize,
      });
      break;
    case "parked":
      logger.error("scheduler.case_law_redaction_tombstone_parked", {
        "caseLawRedactionTombstones.decisionId": outcome.decisionId,
        "caseLawRedactionTombstones.reason": outcome.reason,
      });
      break;
    case "waiting":
      logger.warn("scheduler.case_law_redaction_tombstones_lock_timeout", {
        "caseLawRedactionTombstones.lockTimeouts": outcome.lockTimeouts,
        "caseLawRedactionTombstones.backoffMs": outcome.backoffMs,
      });
      break;
    case "stopped":
      logger.error("scheduler.case_law_redaction_tombstones_stopped", {
        "caseLawRedactionTombstones.reason": outcome.reason,
      });
      break;
    default:
      outcome satisfies never;
      panic("Unhandled redaction tombstone backfill outcome");
  }
};

/**
 * One bounded, checkpointed pass over historical redaction audits. A new
 * redaction tombstones its decision before it writes its audit, so the job
 * disables itself after the historical range reaches a fixed point. `clock`
 * is monotonic, in milliseconds.
 */
export const createRedactionTombstoneBackfill =
  ({
    statementTimeoutMs,
    clock = () => performance.now(),
  }: {
    statementTimeoutMs: number;
    clock?: () => number;
  }) =>
  async ({
    db,
    dueAt,
    job,
    logger,
    scheduleContinuation,
    signal,
  }: SchedulerTaskContext): Promise<Result<void, SchedulerTaskFailure>> => {
    signal.throwIfAborted();
    const startedAt = clock();
    // stored-cursor: the payload also names the parked and carried decisions,
    // which a new lap would forget
    const progress = v.parse(progressSchema, job.payload ?? {});
    const lease = {
      jobId: job.id,
      leaseToken:
        job.lockedBy ??
        panic(
          "Case-law redaction tombstone backfill requires a scheduler lease",
        ),
    };

    const runner = async <T>(
      run: (tx: Transaction) => Promise<T>,
    ): Promise<T> => await withAggregateTransaction(db, run);
    const boundTx = async (tx: Transaction) =>
      await setSharedTransactionTimeouts(tx, {
        statementTimeoutMs,
        lockTimeoutMs: 1000,
      });
    // The page is fixed before the repair, so a repair that fails still knows
    // which decisions it took. An audit written since has nothing to repair:
    // a redaction tombstones its decision before it writes one.
    const decisionIds =
      progress.carried.length > 0
        ? progress.carried.map(brandPersistedCaseLawDecisionId)
        : await runner(async (tx) => {
            await boundTx(tx);
            return await auditedPageTx(tx, progress);
          });
    const lastDecisionId = decisionIds.at(-1);
    if (lastDecisionId === undefined) {
      await runner(
        async (tx) =>
          await saveJobTx(tx, lease, {
            enabled: false,
            payload: { ...progress, lockTimeouts: 0 },
          }),
      );
      logBackfilled(logger, { status: "complete", repaired: 0 });
      return Result.ok();
    }
    const page = { decisionIds, lastDecisionId };

    // A tombstoned decision answers no citation, so the page is graph work.
    const repairPageTx = async (
      tx: ExclusiveCitationGraphTransaction<Transaction>,
    ) => {
      await boundTx(tx);

      // The sources first, then the rows: the desired writers' lock order, so
      // the tombstone below projects each decision in this transaction.
      const projectionLock = await lockCaseLawProjectabilitySourcesTx(
        tx,
        decisionIds,
      );
      await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds });
      const repairRows = await tx
        .select({
          astKey: caseLawDecisions.astS3Key,
          id: caseLawDecisions.id,
          sectionsKey: caseLawDecisions.normalizedS3Key,
          textKey: caseLawDecisions.textS3Key,
        })
        .from(caseLawDecisions)
        .where(
          and(
            inArray(caseLawDecisions.id, decisionIds),
            isNull(caseLawDecisions.redactedAt),
          ),
        );
      const repairIds = repairRows.map(({ id }) => id);

      if (repairIds.length > 0) {
        // Any upload that reserved before this row lock becomes cleanup work;
        // settlement rechecks the tombstone after acquiring the same lock.
        await cancelCaseLawCorpusUploadIntents({ tx, decisionIds: repairIds });
        await enqueueStoredCaseLawCorpusKeyCleanupsTx({
          tx,
          stored: repairRows.flatMap(({ astKey, id, sectionsKey, textKey }) => {
            const fallbackKey = textKey ?? sectionsKey ?? astKey;
            return fallbackKey === null
              ? []
              : [
                  {
                    decisionId: id,
                    textKey: textKey ?? fallbackKey,
                    sectionsKey: sectionsKey ?? fallbackKey,
                    astKey: astKey ?? fallbackKey,
                  },
                ];
          }),
        });
      }

      // The audit is authoritative even if pre-fence ingestion restored a
      // historical payload. Own every object key durably, remove projections
      // for the full audit page (including rows repaired by v1), then scrub the
      // row in the same transaction so no restored content remains readable.
      const { value: repaired } = await writeDecisionResolution(
        tx,
        repairIds,
        async (rowTx) => {
          // audit: skip — bounded compatibility repair derived from append-only
          // redaction audit rows.
          await rowTx
            .delete(caseLawSearchDocuments)
            .where(inArray(caseLawSearchDocuments.decisionId, decisionIds));
          const rows =
            repairIds.length === 0
              ? []
              : await rowTx
                  .update(caseLawDecisions)
                  .set({
                    analysis: null,
                    astS3Key: null,
                    corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
                    contentHash: null,
                    documentAst: null,
                    fulltext: null,
                    normalizedS3Key: null,
                    redactedAt: sql`(
                    SELECT max(${caseLawIndexJobs.createdAt})
                    FROM ${caseLawIndexJobs}
                    WHERE ${caseLawIndexJobs.decisionId} = ${caseLawDecisions.id}
                      AND ${caseLawIndexJobs.operation} = 'redact'
                  )`,
                    sections: null,
                    sourceRaw: null,
                    textS3Key: null,
                  })
                  .where(
                    and(
                      inArray(caseLawDecisions.id, repairIds),
                      isNull(caseLawDecisions.redactedAt),
                    ),
                  )
                  .returning({ id: caseLawDecisions.id });
          // v1/v2 already tombstoned the derived payload and corpus pointers.
          // v3 also erases the inline publisher payload those versions left
          // behind.
          await rowTx
            .update(caseLawDecisions)
            .set({ sourceRaw: null })
            .where(
              and(
                inArray(caseLawDecisions.id, decisionIds),
                isNotNull(caseLawDecisions.sourceRaw),
              ),
            );
          return { value: rows, written: writtenDecisions(rows) };
        },
      );
      // Redaction also retires the raw reference even when its pointer stays put.
      await recordCorpusPackRefsTx(
        tx,
        repaired.map(({ id }) => id),
      );
      // The tombstone settles each decision and redacts it, both projection
      // inputs: project every one (as an erasure) in this transaction.
      if (projectionLock !== null) {
        await projectCaseLawDecisionsTx(
          tx,
          projectionLock,
          repaired.map(({ id }) => id),
        );
      }

      await extendRepairedDecisions(tx, repaired);

      // Checkpoint last: replaying the same page is idempotent, while advancing
      // first could permanently skip a failed tombstone update. A page that ran
      // lets the next one grow back.
      await saveJobTx(tx, lease, {
        payload: {
          ...progress,
          cursor: lastDecisionId,
          pageSize: Math.min(
            progress.pageSize * 2,
            REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE,
          ),
          carried: [],
          lockTimeouts: 0,
        },
      });
      return { status: "progress" as const, repaired: repaired.length };
    };

    const ran = await Result.tryPromise({
      try: async () =>
        await queueCitationGraphTransaction(runner, repairPageTx),
      catch: (cause: unknown) => cause,
    });
    if (ran.isOk()) {
      if (ran.value === null) {
        // The graph stayed held past the wait; the next run takes this page.
        logger.warn("scheduler.case_law_redaction_tombstones_graph_held", {
          "caseLawRedactionTombstones.decisions": decisionIds.length,
        });
      } else {
        logBackfilled(logger, ran.value);
      }
      return Result.ok();
    }
    const stopped = await runner(
      async (tx) =>
        await saveFailedPageTx(tx, { error: ran.error, lease, progress, page }),
    );
    if (stopped.status === "waiting") {
      // The wait starts now: the claim, plus the time this run has spent.
      const waitMs = clock() - startedAt + stopped.backoffMs;
      scheduleContinuation(new Date(dueAt.claimedAtDate().getTime() + waitMs));
    }
    logFailedPage(logger, stopped);
    return stopped.status === "stopped"
      ? Result.err(stopped.failure)
      : Result.ok();
  };

export const backfillCaseLawRedactionTombstones =
  createRedactionTombstoneBackfill({
    statementTimeoutMs: REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS,
  });
