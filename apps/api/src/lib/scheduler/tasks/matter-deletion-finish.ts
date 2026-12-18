import { asc, lt, sql } from "drizzle-orm";

import { matterDeletionRemainders } from "@/api/db/schema";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import { lockLegalHoldOrganization } from "@/api/lib/workspaces/legal-holds/holds";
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

/** One matter, under its organization's hold fence, in its own transaction. */
const finishOneMatter = async (db: SchedulerDb, matter: DeletedMatter) =>
  await withAggregateTransaction(db, async (tx) => {
    const { organizationId, workspaceId } = matter;
    await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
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

/**
 * Finish matter deletions that left records a legal hold on another matter
 * retained. Each matter is checked under its organization's hold fence, so a
 * hold being placed or released is either seen or waits.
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
  for (const matter of matters) {
    signal.throwIfAborted();
    const outcome = await finishOneMatter(db, matter);
    finished += outcome.finished ? 1 : 0;
  }
  logger.info("scheduler.matter_deletions_finished", {
    "matterDeletions.checked": matters.length,
    "matterDeletions.finished": finished,
  });
};
