import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";

import { entities, notificationMutes } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { ownTaskMute } from "@/api/lib/notifications/notification-mutes";
import { listItem } from "@/api/lib/tasks/work-task";

const readTaskMuteState = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "Read whether the user silenced a task. While muted, only a comment " +
      "that names the user reaches them about the task. Private to the user.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    access: "read",
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "notification_inbox",
      consumesServices: false,
    },
    params: v.strictObject({
      workspaceId: resourceIdSchema("workspace"),
      taskId: resourceIdSchema("entity"),
    }),
  },
  async function* ({ params: { taskId }, safeDb, user, workspaceId }) {
    const [task] = yield* Result.await(
      safeDb(
        async (tx) =>
          await tx
            .select({ muteId: notificationMutes.id })
            .from(entities)
            .leftJoin(
              notificationMutes,
              ownTaskMute({ taskId, userId: user.id }),
            )
            .where(
              and(
                eq(entities.id, taskId),
                eq(entities.workspaceId, workspaceId),
                listItem(entities),
              ),
            )
            .limit(1),
      ),
    );
    if (task === undefined) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "task_not_found",
          message: "Task not found",
        }),
      );
    }
    return Result.ok({
      muteState:
        task.muteId === null
          ? NOTIFICATION_MUTE_STATE.unmuted
          : NOTIFICATION_MUTE_STATE.muted,
    });
  },
);

export default readTaskMuteState;
