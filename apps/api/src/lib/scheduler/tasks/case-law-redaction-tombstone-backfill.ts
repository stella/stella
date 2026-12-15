import { panic } from "better-result";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import { isUuid } from "@stll/uuid-codec";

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
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import {
  cancelCaseLawCorpusUploadIntents,
  enqueueStoredCaseLawCorpusKeyCleanupsTx,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  lockCaseLawProjectabilitySourcesTx,
  projectCaseLawDecisionsTx,
} from "@/api/lib/legal-search/corpus-projectability-write";
import type { SchedulerTask } from "@/api/lib/scheduler/types";

export const BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK =
  "caseLaw.backfillRedactionTombstones" as const;

export const REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS = 30_000;
// Fifty decisions keep one page, its projection batches included, under the
// scheduler's default statement ceiling.
const BACKFILL_LIMIT = 50;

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

const parseCursor = (
  payload: Record<string, unknown> | null,
): string | null => {
  const value = payload?.["cursor"];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || !isUuid(value)) {
    return panic("Case-law redaction tombstone cursor must be a UUID");
  }
  return value;
};

/**
 * One bounded, checkpointed pass over historical redaction audits. New audit
 * rows are fenced by migration triggers, so the job disables itself after the
 * immutable historical range reaches a fixed point.
 */
export const backfillCaseLawRedactionTombstones: SchedulerTask = async ({
  db,
  job,
  logger,
  signal,
}) => {
  signal.throwIfAborted();
  const cursor = parseCursor(job.payload);
  const leaseToken =
    job.lockedBy ??
    panic("Case-law redaction tombstone backfill requires a scheduler lease");

  const runner = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
    await withAggregateTransaction(db, run);
  // A tombstoned decision answers no citation, so the page is graph work.
  const outcome = await queueCitationGraphTransaction(runner, async (tx) => {
    await setSharedTransactionTimeouts(tx, {
      statementTimeoutMs: REDACTION_TOMBSTONE_BACKFILL_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: 1000,
    });
    const page = await tx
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
      .limit(BACKFILL_LIMIT);
    const decisionIds = page.flatMap(({ decisionId }) =>
      decisionId === null ? [] : [decisionId],
    );
    const lastDecisionId = decisionIds.at(-1);
    if (!lastDecisionId) {
      // audit: skip — disables a versioned one-shot repair; scheduler job runs
      // retain the operator trail.
      await tx
        .update(schedulerJobs)
        .set({ enabled: false })
        .where(
          and(
            eq(schedulerJobs.id, job.id),
            eq(schedulerJobs.lockedBy, leaseToken),
          ),
        );
      return { status: "complete" as const, repaired: 0 };
    }

    // The sources first, then the rows: the desired writers' lock order, so
    // the tombstone below projects each decision in this transaction.
    const projectionLock = await lockCaseLawProjectabilitySourcesTx(
      tx,
      decisionIds,
    );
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
      )
      .for("update");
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

    // v1/v2 already tombstoned the derived payload and corpus pointers. v3
    // also erases the inline publisher payload those versions left behind.
    await tx
      .update(caseLawDecisions)
      .set({ sourceRaw: null })
      .where(
        and(
          inArray(caseLawDecisions.id, decisionIds),
          isNotNull(caseLawDecisions.sourceRaw),
        ),
      );

    await extendRepairedDecisions(tx, repaired);

    // Checkpoint last: replaying the same page is idempotent, while advancing
    // first could permanently skip a failed tombstone update.
    await tx
      .update(schedulerJobs)
      .set({ payload: { cursor: lastDecisionId } })
      .where(
        and(
          eq(schedulerJobs.id, job.id),
          eq(schedulerJobs.lockedBy, leaseToken),
        ),
      );
    return { status: "progress" as const, repaired: repaired.length };
  });

  if (outcome === null) {
    // The graph stayed held past the wait; the next run takes this page.
    return;
  }

  logger.info("scheduler.case_law_redaction_tombstones_backfilled", {
    "caseLawRedactionTombstones.repaired": outcome.repaired,
    "caseLawRedactionTombstones.status": outcome.status,
  });
};
