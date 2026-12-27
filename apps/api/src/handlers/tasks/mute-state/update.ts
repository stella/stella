import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { newNotificationRealtimeEvent } from "@stll/api-contract";
import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";
import type { NotificationMuteState } from "@stll/api-contract/notifications";

import { resultTx } from "@/api/db/safe-db";
import { entities, notificationMutes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { ownTaskMute } from "@/api/lib/notifications/notification-mutes";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { broadcastToUser } from "@/api/lib/sse";
import { listItem } from "@/api/lib/tasks/work-task";

type MuteWrite = {
  organizationId: SafeId<"organization">;
  taskId: SafeId<"entity">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/** Brings the person's mute of a task to `muteState`; true when that changed it. */
const writeMuteState = async (
  tx: Transaction,
  muteState: NotificationMuteState,
  { taskId, userId, ...matter }: MuteWrite,
): Promise<boolean> => {
  switch (muteState) {
    case NOTIFICATION_MUTE_STATE.muted: {
      // audit: skip - the person's own delivery preference, private to them.
      const added = await tx
        .insert(notificationMutes)
        .values({
          id: createSafeId<"notificationMute">(),
          ...matter,
          taskId,
          userId,
        })
        .onConflictDoNothing()
        .returning({ id: notificationMutes.id });
      return added.length > 0;
    }
    case NOTIFICATION_MUTE_STATE.unmuted: {
      // audit: skip - the person's own delivery preference, private to them.
      const removed = await tx
        .delete(notificationMutes)
        .where(ownTaskMute({ taskId, userId }))
        .returning({ id: notificationMutes.id });
      return removed.length > 0;
    }
    default:
      muteState satisfies never;
      return panic(`Unhandled mute state: ${String(muteState)}`);
  }
};

const updateTaskMuteState = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Silence a task for the user, or let its news reach them again. While " +
      "muted, only a comment that names the user reaches them about the task, " +
      "in the app, by push or by email. Private to the user: nobody else is " +
      "told or can see it. Idempotent: asking for the state the task already " +
      "has changes nothing.",
    // permissions-exempt: the write touches only the caller's own mute
    // (user-scoped RLS); reading the matter is the access floor.
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    access: "write",
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["workspace", "entity"],
    },
    realtime: noResourceSetUpdates(
      "Per-reader state: the reader's own devices read their notifications again on the user event this handler sends.",
    ),
    mcp: {
      type: "capability",
      reason: "notification_inbox",
      consumesServices: false,
    },
    params: v.strictObject({
      workspaceId: resourceIdSchema("workspace"),
      taskId: resourceIdSchema("entity"),
    }),
    body: v.strictObject({
      muteState: v.picklist(Object.values(NOTIFICATION_MUTE_STATE)),
    }),
  },
  async function* ({
    body: { muteState },
    params: { taskId },
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    const organizationId = session.activeOrganizationId;
    const changed = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // Holds the task while its mute is written, so that one deleted
        // meanwhile is not found. The matter first, as a deletion locks them.
        await withAggregateLock({
          aggregate: "workspace",
          id: { id: workspaceId, organizationId },
          mode: "key share",
          tx,
        });
        await withAggregateLock({
          aggregate: "entity",
          id: { id: taskId, workspaceId },
          mode: "key share",
          tx,
        });
        const tasks = await tx
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              eq(entities.id, taskId),
              eq(entities.workspaceId, workspaceId),
              listItem(entities),
            ),
          )
          .limit(1);
        if (tasks.length === 0) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "task_not_found",
              message: "Task not found",
            }),
          );
        }
        return Result.ok(
          await writeMuteState(tx, muteState, {
            organizationId,
            taskId,
            userId: user.id,
            workspaceId,
          }),
        );
      }),
    );
    if (changed) {
      broadcastToUser(user.id, organizationId, newNotificationRealtimeEvent());
    }
    return Result.ok({ muteState });
  },
);

export default updateTaskMuteState;
