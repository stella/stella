import { panic, Result } from "better-result";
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
import {
  cancelCaseLawCorpusUploadIntents,
  enqueueStoredCaseLawCorpusKeyCleanupsTx,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  lockCaseLawProjectabilitySourcesTx,
  projectCaseLawDecisionsTx,
} from "@/api/lib/legal-search/corpus-projectability-write";
import { isPgStatementTimeout } from "@/api/lib/pg-error";
import { REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";
import type { RedactionTombstoneBackfillProgress } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";
import type { SchedulerTask } from "@/api/lib/scheduler/types";

export const BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK =
  "caseLaw.backfillRedactionTombstones" as const;

export const REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS = 30_000;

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
  parked: v.optional(
    v.array(
      v.object({
        decisionId: decisionIdSchema,
        reason: v.literal("statement-timeout"),
      }),
    ),
    [],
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

type BackfillLease = { jobId: string; leaseToken: string };

/** Move the job on, under its lease. */
const saveJobTx = async (
  tx: Pick<Transaction, "update">,
  { jobId, leaseToken }: BackfillLease,
  changes: { enabled: false } | { payload: RedactionTombstoneBackfillProgress },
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
 * takes half of it, so one heavy decision cannot hold the graph again and
 * again. A decision that times out alone is parked and passed over.
 * Null when there was no decision to pass.
 */
const shrinkPageTx = async (
  tx: Transaction,
  lease: BackfillLease,
  progress: RedactionTombstoneBackfillProgress,
) => {
  if (progress.pageSize > 1) {
    const pageSize = Math.floor(progress.pageSize / 2);
    await saveJobTx(tx, lease, { payload: { ...progress, pageSize } });
    return { status: "halved" as const, pageSize };
  }
  const decisionId = (await auditedPageTx(tx, progress)).at(0);
  if (decisionId === undefined) {
    return null;
  }
  const parked = { decisionId, reason: "statement-timeout" as const };
  await saveJobTx(tx, lease, {
    payload: {
      cursor: decisionId,
      pageSize: 1,
      parked: [...progress.parked, parked],
    },
  });
  return { status: "parked" as const, ...parked };
};

/**
 * One bounded, checkpointed pass over historical redaction audits. New audit
 * rows are fenced by migration triggers, so the job disables itself after the
 * immutable historical range reaches a fixed point.
 */
export const createRedactionTombstoneBackfill =
  ({ statementTimeoutMs }: { statementTimeoutMs: number }): SchedulerTask =>
  async ({ db, job, logger, signal }) => {
    signal.throwIfAborted();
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
    // A tombstoned decision answers no citation, so the page is graph work.
    const repairPageTx = async (
      tx: ExclusiveCitationGraphTransaction<Transaction>,
    ) => {
      await setSharedTransactionTimeouts(tx, {
        statementTimeoutMs,
        lockTimeoutMs: 1000,
      });
      const decisionIds = await auditedPageTx(tx, progress);
      const lastDecisionId = decisionIds.at(-1);
      if (!lastDecisionId) {
        await saveJobTx(tx, lease, { enabled: false });
        return { status: "complete" as const, repaired: 0 };
      }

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
        },
      });
      return { status: "progress" as const, repaired: repaired.length };
    };

    const ran = await Result.tryPromise({
      try: async () =>
        await queueCitationGraphTransaction(runner, repairPageTx),
      catch: (cause: unknown) => cause,
    });
    const afterFailure = async (error: unknown) =>
      (isPgStatementTimeout(error)
        ? await runner(async (tx) => await shrinkPageTx(tx, lease, progress))
        : null) ?? abortTransaction(error);
    const outcome = ran.isErr() ? await afterFailure(ran.error) : ran.value;

    // Null: the graph stayed held past the wait; the next run takes this page.
    switch (outcome?.status) {
      case undefined:
        break;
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
      case "complete":
      case "progress":
        logger.info("scheduler.case_law_redaction_tombstones_backfilled", {
          "caseLawRedactionTombstones.repaired": outcome.repaired,
          "caseLawRedactionTombstones.status": outcome.status,
        });
        break;
      default:
        outcome satisfies never;
        panic("Unhandled redaction tombstone backfill outcome");
    }
  };

export const backfillCaseLawRedactionTombstones =
  createRedactionTombstoneBackfill({
    statementTimeoutMs: REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS,
  });
