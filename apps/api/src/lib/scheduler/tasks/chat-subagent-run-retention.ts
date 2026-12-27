import { and, asc, inArray, lt, not, sql } from "drizzle-orm";

import {
  CHAT_SUBAGENT_RUN_RETENTION_MS,
  chatSubagentRuns,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockIdleChatThreadsOnTx,
  withAggregateTransaction,
  withSkipLockedBatch,
} from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import {
  chatSubagentRunHeld,
  shareLegalHoldFences,
} from "@/api/lib/workspaces/legal-holds/holds";

export const SWEEP_CHAT_SUBAGENT_RUNS_TASK = "chat.sweepSubagentRuns" as const;

const CHAT_SUBAGENT_RUN_SWEEP_BATCH_SIZE = 200;
const CHAT_SUBAGENT_RUN_SWEEP_BATCHES = 16;

/** Runs untouched past their retention that no legal hold retains. */
const expiredRuns = (cutoff: string) =>
  and(
    lt(chatSubagentRuns.updatedAt, sql`${cutoff}::timestamptz`),
    not(chatSubagentRunHeld),
  );

/**
 * Delete one batch of expired runs. The batch is read through the
 * `updated_at` index and deleted by key, so a run reads the expired rows
 * only, however many live ones there are; each is checked against its
 * organization's active holds through their partial index. The batch is
 * claimed and deleted under its organizations' hold fences and its chats'
 * rows, so a hold placed after the read, or a matter a chat drew on since,
 * still keeps its runs. A chat in use keeps its runs until the next sweep.
 */
const deleteExpiredChatSubagentRuns = async (
  db: SchedulerDb,
  cutoff: string,
) => {
  const { items: batch } = await withAggregateTransaction(
    db,
    async (tx) =>
      // due-rows: held runs are left out, and the rest are deleted
      await readCursorPage(
        tx
          .select({
            id: chatSubagentRuns.id,
            organizationId: chatSubagentRuns.organizationId,
            threadId: chatSubagentRuns.threadId,
          })
          .from(chatSubagentRuns)
          .where(expiredRuns(cutoff))
          .orderBy(asc(chatSubagentRuns.updatedAt)),
        {
          limit: CHAT_SUBAGENT_RUN_SWEEP_BATCH_SIZE,
          cursorForItem: (run) => run.id,
        },
      ),
  );
  if (batch.length === 0) {
    return 0;
  }
  let idleThreadIds: SafeId<"chatThread">[] = [];
  // due-rows: the same transaction deletes the runs no hold keeps
  return await withSkipLockedBatch({
    database: db,
    limit: CHAT_SUBAGENT_RUN_SWEEP_BATCH_SIZE,
    prepare: async (tx) => {
      await shareLegalHoldFences({
        tx,
        organizationIds: batch.map((row) => row.organizationId),
      });
      idleThreadIds = await lockIdleChatThreadsOnTx({
        tx,
        threadIds: batch.map((row) => row.threadId),
      });
    },
    select: (tx) =>
      tx
        .select({ id: chatSubagentRuns.id })
        .from(chatSubagentRuns)
        .where(
          and(
            inArray(
              chatSubagentRuns.id,
              batch.map(({ id }) => id),
            ),
            inArray(chatSubagentRuns.threadId, idleThreadIds),
            expiredRuns(cutoff),
          ),
        )
        .$dynamic(),
    run: async (tx, expired) => {
      if (expired.length === 0) {
        return 0;
      }
      // audit: skip - Scheduled expiry of subagent transcripts under the aggregated scheduler audit.
      const rows = await tx
        .delete(chatSubagentRuns)
        .where(
          and(
            inArray(
              chatSubagentRuns.id,
              expired.map(({ id }) => id),
            ),
            not(chatSubagentRunHeld),
          ),
        )
        .returning({ id: chatSubagentRuns.id });
      return rows.length;
    },
  });
};

export const sweepChatSubagentRuns: SchedulerTask = async ({
  db,
  dueAt,
  logger,
  signal,
}) => {
  signal.throwIfAborted();
  const cutoff = new Date(
    dueAt.toDate().getTime() - CHAT_SUBAGENT_RUN_RETENTION_MS,
  ).toISOString();
  let deleted = 0;
  for (
    let batch = 0;
    batch < CHAT_SUBAGENT_RUN_SWEEP_BATCHES && !signal.aborted;
    batch += 1
  ) {
    const count = await deleteExpiredChatSubagentRuns(db, cutoff);
    deleted += count;
    if (count < CHAT_SUBAGENT_RUN_SWEEP_BATCH_SIZE) {
      break;
    }
  }
  logger.info("scheduler.chat_subagent_runs_swept", {
    "chatSubagentRuns.deleted": deleted,
  });
};
