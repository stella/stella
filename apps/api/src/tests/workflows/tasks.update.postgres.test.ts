import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  ENTITY_PRIORITY,
  TASK_STATUS,
} from "@stll/api-contract/entity-options";

import { entities } from "@/api/db/schema";
import updateTask from "@/api/handlers/tasks/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateTask,
  "reprioritizing a task preserves its open status and the read-only task",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        scopedDb,
        writable,
        locked,
        read,
        before,
      }) => {
        const versions = await scopedDb(
          async (tx) =>
            await tx
              .select({
                id: entities.id,
                updatedAt: entities.updatedAt,
                createdAt: entities.createdAt,
              })
              .from(entities)
              .where(
                and(
                  eq(entities.workspaceId, workspaceId),
                  eq(entities.kind, "task"),
                ),
              ),
        );
        const input = (taskId: SafeId<"entity">) =>
          createTestHandlerContext<Parameters<typeof updateTask.handler>[0]>({
            ...context(
              new Request(`https://example.test/v1/tasks/${workspaceId}`, {
                method: "PATCH",
              }),
              "/v1/tasks/:workspaceId",
            ),
            body: {
              taskId,
              expectedUpdatedAt:
                versions
                  .find((row) => row.id === taskId)
                  ?.updatedAt?.toISOString() ?? panic("Missing version"),
              priority: ENTITY_PRIORITY.URGENT,
              sortOrder: "a1",
            },
          });
        const initial = {
          status: TASK_STATUS.OPEN,
          priority: null,
          sortOrder: null,
        };
        const unchanged = { id: locked.task.id, ...initial };
        await verify({
          read: async () => ({
            ...(await read()),
            tasks: new Set(
              await scopedDb(
                async (tx) =>
                  await tx
                    .select({
                      id: entities.id,
                      status: entities.status,
                      priority: entities.priority,
                      sortOrder: entities.sortOrder,
                    })
                    .from(entities)
                    .where(
                      and(
                        eq(entities.workspaceId, workspaceId),
                        eq(entities.kind, "task"),
                      ),
                    ),
              ),
            ),
          }),
          before: {
            ...before,
            tasks: new Set([unchanged, { id: writable.task.id, ...initial }]),
          },
          refused: input(locked.task.id),
          refusal: { code: 409, response: { message: "Task is read-only" } },
          retry: input(writable.task.id),
          // The answer carries the version stored, for the caller's next change.
          storedSuccess: async () => ({
            success: true,
            updatedAt: await scopedDb(
              async (tx) =>
                (
                  await tx
                    .select({ updatedAt: entities.updatedAt })
                    .from(entities)
                    .where(
                      and(
                        eq(entities.workspaceId, workspaceId),
                        eq(entities.id, writable.task.id),
                      ),
                    )
                ).at(0)?.updatedAt,
            ),
          }),
          after: {
            ...before,
            tasks: new Set([
              unchanged,
              {
                id: writable.task.id,
                status: TASK_STATUS.OPEN,
                priority: ENTITY_PRIORITY.URGENT,
                sortOrder: "a1",
              },
            ]),
            events: [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceId: writable.task.id,
                userId,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
