import { Result } from "better-result";
import { deepStrictEqual, strictEqual } from "node:assert";

import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { notificationMutes } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import updateMuteState from "@/api/handlers/tasks/mute-state/update";
import { unwrapStatus } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateMuteState,
  "taking a mute back removes that one alone and changes nothing on the task, and a task deleted meanwhile is not found",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(databaseUrl, async (task) => {
      const { muted, unmuted } = NOTIFICATION_MUTE_STATE;
      const { context, documentId, locked, scopedDb, userId, workspaceId } =
        task;
      const place = (taskId: SafeId<"entity">) =>
        context(
          new Request(
            `https://example.test/v1/tasks/${workspaceId}/${taskId}/mute-state`,
            { method: "PATCH" },
          ),
          "/v1/tasks/:workspaceId/:taskId/mute-state",
        );
      const input = (
        taskId: SafeId<"entity">,
        muteState: typeof muted | typeof unmuted,
        safeDb = place(taskId).safeDb,
      ) =>
        createTestHandlerContext<Parameters<typeof updateMuteState.handler>[0]>(
          {
            ...place(taskId),
            safeDb,
            params: { workspaceId, taskId },
            body: { muteState },
          },
        );
      const mutes = async () =>
        new Set(
          await scopedDb(
            async (tx) =>
              await tx
                .select({
                  taskId: notificationMutes.taskId,
                  userId: notificationMutes.userId,
                })
                .from(notificationMutes),
          ),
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
          mutes: await mutes(),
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

      const taskId = task.writable.task.id;
      const {
        audit,
        session: { activeOrganizationId: organizationId },
      } = place(taskId);
      await withContendingWriters(
        databaseUrl,
        async ({ holder, race, waiter }) => {
          const answer = await race(async ({ block }) => {
            await createScopedDb(
              markRlsDatabase(holder.db),
              [workspaceId],
              organizationId,
              userId,
            )(async (tx) => {
              const deleted = await Result.gen(() =>
                deleteEntitiesHandler({
                  enqueueCleanup: async () => undefined,
                  flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
                  safeDb: safeDbFromScoped(async (run) => await run(tx)),
                  organizationId,
                  workspaceId,
                  deletedByUserId: userId,
                  recordAuditEvent: audit,
                  body: { entityIds: [taskId] },
                }),
              );
              strictEqual(deleted.isOk(), true);
              await block(
                async () =>
                  await updateMuteState.handler(
                    input(
                      taskId,
                      muted,
                      createSafeDb(
                        markRlsDatabase(waiter.db),
                        [workspaceId],
                        organizationId,
                        userId,
                      ),
                    ),
                  ),
              );
            });
          });
          deepStrictEqual(unwrapStatus(answer), {
            code: 404,
            value: { code: "task_not_found", message: "Task not found" },
          });
          deepStrictEqual(await mutes(), new Set([kept]));
        },
      );
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
