import { and, eq, sql } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import { auditLogs, taskAssignees, workspaceMembers } from "@/api/db/schema";
import moveAssignee from "@/api/handlers/tasks/assignees/move";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { ASSIGNEE_WITHOUT_ACCESS_MESSAGE } from "@/api/lib/tasks/assignment-membership";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  moveAssignee,
  "an invalid destination preserves the assignment until the reviewer takes it over",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const fromUserId = mintAuthProviderId<"user">();
      await db.insert(user).values({
        id: fromUserId,
        name: "Original assignee",
        email: `${fromUserId}@example.test`,
        emailVerified: true,
      });
      try {
        await withTaskWorkflow(
          databaseUrl,
          async ({
            workspaceId,
            context,
            userId,
            writable,
            locked,
            read,
            before,
          }) => {
            const taskId = writable.task.id;
            const input = (toUserId: SafeId<"user">) =>
              createTestHandlerContext<
                Parameters<typeof moveAssignee.handler>[0]
              >({
                ...context(
                  new Request(
                    `https://example.test/v1/tasks/${workspaceId}/assignees/move`,
                    {
                      method: "POST",
                    },
                  ),
                  "/v1/tasks/:workspaceId/assignees/move",
                ),
                body: { taskId, fromUserId, toUserId },
              });
            const retry = input(userId);
            const organizationId = retry.session.activeOrganizationId;
            await db.insert(member).values({
              id: mintAuthProviderIdValue(),
              organizationId,
              userId: fromUserId,
              role: "member",
              createdAt: new Date("2026-01-02T00:00:00Z"),
            });
            await db
              .insert(workspaceMembers)
              .values({ workspaceId, userId: fromUserId });
            const original = {
              ...writable.assignee,
              id: createSafeId<"taskAssignee">(),
              userId: fromUserId,
            };
            const reviewer = {
              ...writable.assignee,
              role: TASK_ASSIGNEE_ROLE.REVIEWER,
            };
            await retry.scopedDb(async (tx) => {
              await tx
                .insert(taskAssignees)
                .values({ workspaceId, ...original });
              await tx
                .update(taskAssignees)
                .set({ role: reviewer.role })
                .where(eq(taskAssignees.id, reviewer.id));
            });
            const event = {
              action: AUDIT_ACTION.UPDATE,
              resourceId: taskId,
              userId,
            };
            await verify({
              read: async () => ({
                ...(await read()),
                changes: new Set(
                  await retry.scopedDb(
                    async (tx) =>
                      await tx
                        .select({
                          change: sql<string>`${auditLogs.metadata} ->> 'change'`,
                          assignee: sql<string>`${auditLogs.metadata} ->> 'assigneeUserId'`,
                        })
                        .from(auditLogs)
                        .where(
                          and(
                            eq(auditLogs.organizationId, organizationId),
                            eq(auditLogs.workspaceId, workspaceId),
                            eq(
                              auditLogs.resourceType,
                              AUDIT_RESOURCE_TYPE.ENTITY,
                            ),
                            eq(auditLogs.resourceId, taskId),
                          ),
                        ),
                  ),
                ),
              }),
              before: {
                ...before,
                assignees: new Set([locked.assignee, original, reviewer]),
                changes: new Set(),
              },
              refused: input(mintAuthProviderId<"user">()),
              refusal: {
                code: 400,
                response: { message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE },
              },
              retry,
              success: { success: true },
              after: {
                ...before,
                events: [event, event],
                changes: new Set([
                  { change: "assignee-removed", assignee: fromUserId },
                  { change: "assignee-added", assignee: userId },
                ]),
              },
            });
          },
        );
      } finally {
        await db.delete(user).where(eq(user.id, fromUserId));
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
