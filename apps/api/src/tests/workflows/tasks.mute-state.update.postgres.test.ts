import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";

import { notificationMutes } from "@/api/db/schema";
import updateMuteState from "@/api/handlers/tasks/mute-state/update";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateMuteState,
  "taking a mute back removes that one alone, and changes nothing on the task",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(databaseUrl, async (task) => {
      const { muted, unmuted } = NOTIFICATION_MUTE_STATE;
      const { context, documentId, locked, scopedDb, userId, workspaceId } =
        task;
      const input = (
        taskId: SafeId<"entity">,
        muteState: typeof muted | typeof unmuted,
      ) =>
        createTestHandlerContext<Parameters<typeof updateMuteState.handler>[0]>(
          {
            ...context(
              new Request(
                `https://example.test/v1/tasks/${workspaceId}/${taskId}/mute-state`,
                { method: "PATCH" },
              ),
              "/v1/tasks/:workspaceId/:taskId/mute-state",
            ),
            params: { workspaceId, taskId },
            body: { muteState },
          },
        );
      const mute = async (taskId: SafeId<"entity">) =>
        await updateMuteState.handler(input(taskId, muted));
      await mute(task.writable.task.id);
      await mute(locked.task.id);
      const kept = { taskId: locked.task.id, userId };
      const before = {
        ...task.before,
        mutes: new Set([{ taskId: task.writable.task.id, userId }, kept]),
      };
      await verify({
        read: async () => ({
          ...(await task.read()),
          mutes: new Set(
            await scopedDb(
              async (tx) =>
                await tx
                  .select({
                    taskId: notificationMutes.taskId,
                    userId: notificationMutes.userId,
                  })
                  .from(notificationMutes),
            ),
          ),
        }),
        before,
        // A document of the matter: only a task can be silenced.
        refused: input(documentId, unmuted),
        refusal: {
          code: 404,
          response: { code: "task_not_found", message: "Task not found" },
        },
        retry: input(task.writable.task.id, unmuted),
        success: { muteState: unmuted },
        after: { ...before, mutes: new Set([kept]) },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
