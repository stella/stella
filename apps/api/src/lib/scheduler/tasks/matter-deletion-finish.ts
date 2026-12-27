import { Result } from "better-result";
import { asc, eq, lt, sql } from "drizzle-orm";

import { matterDeletionRemainders } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import {
  lockLegalHoldOrganization,
  releasedHoldWithinGrace,
} from "@/api/lib/workspaces/legal-holds/holds";
import {
  matterDeletionFinish,
  readMatterDeletionFinish,
} from "@/api/lib/workspaces/legal-holds/matter-derived-records";
import type { DeletedMatter } from "@/api/lib/workspaces/legal-holds/matter-derived-records";

export const FINISH_MATTER_DELETIONS_TASK =
  "legalHolds.finishMatterDeletions" as const;

/** Matters one run looks at; the least recently checked go first. */
const FINISH_MATTER_DELETIONS_BATCH_SIZE = 50;

const AUDIT_EXECUTION = {
  performer: {
    id: "matter-deletion-finish",
    name: "Matter deletion finish",
    type: "service" as const,
  },
  trigger: { source: FINISH_MATTER_DELETIONS_TASK, type: "system" as const },
};

/** The matter goes to the back of the line. */
const setChecked = async (tx: Transaction, { workspaceId }: DeletedMatter) => {
  // audit: skip - Marks when a deleted matter was last checked; finishing it records the deletion.
  await tx
    .update(matterDeletionRemainders)
    .set({ checkedAt: sql`now()` })
    .where(eq(matterDeletionRemainders.workspaceId, workspaceId));
};

/**
 * One matter, under its organization's hold fence, in its own transaction.
 * Nothing goes while a hold was released only lately.
 */
const finishOneMatter = async (db: SchedulerDb, matter: DeletedMatter) =>
  await withAggregateTransaction(db, async (tx) => {
    const { organizationId, workspaceId } = matter;
    await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
    if (await releasedHoldWithinGrace(tx, organizationId)) {
      await setChecked(tx, matter);
      return { deleted: 0, finished: false };
    }
    const outcome = readMatterDeletionFinish(
      await tx.execute(matterDeletionFinish(matter)),
    );
    if (outcome.deleted > 0) {
      await recordAuditGroups({
        tx,
        groups: [
          {
            bindings: {
              execution: AUDIT_EXECUTION,
              organizationId,
              workspaceId: null,
              userId: TENANT_SYSTEM_ACTOR.matterDeletionFinish,
            },
            events: [
              {
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
                resourceId: workspaceId,
                metadata: {
                  source: FINISH_MATTER_DELETIONS_TASK,
                  reason: "legal_hold_released",
                  deletedRecords: outcome.deleted,
                },
              },
            ],
          },
        ],
      });
    }
    return outcome;
  });

/** A matter whose finish stopped on an error; a later run tries it again. */
const matterDeletionFinishFailed = failureSink({
  event: "legal_holds.matter_deletion_finish_failed",
  expected: [],
});

/** A failed matter that kept its place: it stays among the next run's first. */
const matterDeletionMarkFailed = failureSink({
  event: "legal_holds.matter_deletion_mark_failed",
  expected: [],
});

/** Send a matter whose finish rolled back to the back of the line. */
const markChecked = async (db: SchedulerDb, matter: DeletedMatter) => {
  await withAggregateTransaction(db, async (tx) => {
    await setChecked(tx, matter);
  });
};

/**
 * Finish matter deletions that left records a legal hold on another matter
 * retained. Each matter is checked under its organization's hold fence, so a
 * hold being placed or released is either seen or waits. A matter that fails
 * is reported, gives up its place and leaves the others to run.
 */
export const finishMatterDeletions: SchedulerTask = async ({
  db,
  dueAt,
  logger,
  signal,
}) => {
  signal.throwIfAborted();
  const { items: matters } = await withAggregateTransaction(
    db,
    async (tx) =>
      await readCursorPage(
        tx
          .select({
            organizationId: matterDeletionRemainders.organizationId,
            workspaceId: matterDeletionRemainders.workspaceId,
          })
          .from(matterDeletionRemainders)
          .where(
            lt(
              matterDeletionRemainders.checkedAt,
              sql`${dueAt.toDate().toISOString()}::timestamptz`,
            ),
          )
          .orderBy(
            asc(matterDeletionRemainders.checkedAt),
            asc(matterDeletionRemainders.workspaceId),
          ),
        {
          limit: FINISH_MATTER_DELETIONS_BATCH_SIZE,
          cursorForItem: (matter) => matter.workspaceId,
        },
      ),
  );
  let finished = 0;
  let failed = 0;
  for (const matter of matters) {
    signal.throwIfAborted();
    const outcome = await Result.tryPromise(
      // db-await-in-loop: one transaction per matter of a bounded batch, so a failing one undoes only its own work
      async () => await finishOneMatter(db, matter),
    );
    if (Result.isOk(outcome)) {
      finished += outcome.value.finished ? 1 : 0;
      continue;
    }
    const ctx = { organizationId: matter.organizationId };
    // A matter stopped with its run did not fail, and it gives up its place
    // all the same: it must not be the first one the next run takes either.
    if (!signal.aborted) {
      observeFailure(outcome.error, { sink: matterDeletionFinishFailed, ctx });
    }
    const marked = await Result.tryPromise(
      // db-await-in-loop: only for a matter that failed, after its own transaction rolled back
      async () => await markChecked(db, matter),
    );
    if (Result.isError(marked)) {
      observeFailure(marked.error, { sink: matterDeletionMarkFailed, ctx });
    }
    signal.throwIfAborted();
    failed += 1;
  }
  logger.info("scheduler.matter_deletions_finished", {
    "matterDeletions.checked": matters.length,
    "matterDeletions.finished": finished,
    "matterDeletions.failed": failed,
  });
};
