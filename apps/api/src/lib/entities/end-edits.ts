import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { lifecycleIs } from "@/api/db/literal-comparison";
import { desktopEditSessions } from "@/api/db/schema";
import type { DesktopEditCloseReason } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { lockOpenDesktopEdits } from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import {
  OWED_WORK_FIRST_TRY,
  oweWorkRows,
} from "@/api/lib/idempotency/owed-work";
import { scheduleDesktopEditCheckpointCleanup } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";

type EndEditsOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  /** Which of the matter's open edits end. */
  where: SQL;
  /** One the row has no value for stands in the audit log alone. */
  reason: Exclude<DesktopEditCloseReason, "access_removed"> | "read_only_base";
  /** Who ends them; everybody else whose text is kept is told. */
  actorUserId: SafeId<"user">;
  now: Date;
};

/**
 * End open edits that can no longer become a version. Text one had saved is
 * kept for recovery; the removal of its file and the news to its author are
 * recorded with it, so none of them can be forgotten. One that saved nothing
 * is only closed. The caller
 * records the returned events with the act that ended the edits.
 */
export const endEditsKeepingText = async ({
  tx,
  organizationId,
  workspaceId,
  where,
  reason,
  actorUserId,
  now,
}: EndEditsOptions): Promise<AuditEvent[]> => {
  const open = await lockOpenDesktopEdits(tx, { workspaceId, where });
  const kept = open.filter(
    ({ savedAt, hash, checkpointSizeBytes }) =>
      savedAt !== null && hash !== null && checkpointSizeBytes !== null,
  );
  const keptIds = new Set(kept.map(({ id }) => id));
  const documentOf = new Map(open.map(({ id, entityId }) => [id, entityId]));
  const events: AuditEvent[] = [];
  const end = async (
    status: "revoked" | "cancelled",
    ids: SafeId<"desktopEditSession">[],
  ) => {
    if (ids.length === 0) {
      return;
    }
    const ended = await transitionBatch({
      tx,
      spec: TRANSITIONS.desktopEditSessions,
      ids,
      options: {
        from: ["open"],
        to: status,
        set: {
          closedAt: now,
          closeReason:
            status === "revoked" && reason !== "read_only_base" ? reason : null,
        },
      },
      recordTransitionAuditEvent: (_tx, rows) => {
        for (const { id } of rows) {
          events.push({
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
            resourceId: id,
            changes: { status: { old: "open", new: status } },
            metadata: { reason, entityId: documentOf.get(id) },
          });
        }
      },
    });
    if (ended.length !== ids.length) {
      panic("Locked edits changed while they were ended");
    }
  };
  await end("revoked", [...keptIds]);
  await end(
    "cancelled",
    open.map(({ id }) => id).filter((id) => !keptIds.has(id)),
  );
  await scheduleDesktopEditCheckpointCleanup(tx, {
    now,
    sessions: kept.map((edit) => ({ ...edit, organizationId })),
  });
  // A folder may end many edits at once, so the next run tells their authors.
  await oweWorkRows(
    tx,
    kept
      .filter(({ createdBy }) => createdBy !== actorUserId)
      .map(({ id }) => ({
        kind: "draft_kept",
        sourceId: id,
        organizationId,
        payload: { sessionId: id, actorUserId, workspaceId },
      })),
    OWED_WORK_FIRST_TRY.task,
  );
  return events;
};

type DetachDraftsOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityIds: readonly SafeId<"entity">[];
  recordAuditEvent: AuditRecorder;
};

/**
 * Let the kept drafts of these documents outlive them: called before the
 * documents go, whose rows would take the drafts along. A draft of an item
 * only some people may see goes with the item, since without it nothing would
 * hide the draft any more.
 */
export const detachKeptDraftsOnTx = async ({
  tx,
  workspaceId,
  entityIds,
  recordAuditEvent,
}: DetachDraftsOptions): Promise<void> => {
  if (entityIds.length === 0) {
    return;
  }
  const detached = await tx
    .update(desktopEditSessions)
    .set({ entityId: null, baseVersionId: null })
    .where(
      and(
        eq(desktopEditSessions.workspaceId, workspaceId),
        inArray(desktopEditSessions.entityId, entityIds),
        lifecycleIs(desktopEditSessions.status, "revoked"),
        eq(desktopEditSessions.entityFeatureGate, "open"),
      ),
    )
    .returning({ id: desktopEditSessions.id });
  if (detached.length === 0) {
    return;
  }
  // Which document it was stands with the end of each edit.
  await recordAuditEvent(
    tx,
    detached.map(({ id }) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
      resourceId: id,
      changes: { document: { old: "attached", new: "deleted" } },
    })),
  );
};
