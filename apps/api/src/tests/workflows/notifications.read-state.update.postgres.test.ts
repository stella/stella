import { eq } from "drizzle-orm";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { notifications } from "@/api/db/schema";
import markNotificationRead from "@/api/handlers/notifications/read-state/update";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withPostgresActor } from "@/api/tests/helpers/postgres-actor-workflow";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  markNotificationRead,
  "a notification marked read is stored as read, and the one beside it stays unread",
  async (verify, databaseUrl) => {
    await withPostgresActor(databaseUrl, async (fixture) => {
      const { ids, testDb } = fixture;
      const { context, workspaceId } = matterActor(fixture);
      const opened = createSafeId<"notification">();
      const unopened = createSafeId<"notification">();
      await testDb.insert(notifications).values(
        [opened, unopened].map((id) => ({
          id,
          userId: ids.userA1,
          organizationId: ids.orgA,
          workspaceId,
          kind: NOTIFICATION_KIND.TASK_ASSIGNED,
          metadata: { actorName: "Alice" },
          idempotencyKey: `read-state:${id}`,
        })),
      );
      const input = (notificationId: typeof opened) =>
        createTestHandlerContext<
          Parameters<typeof markNotificationRead.handler>[0]
        >({
          ...context({
            method: "PATCH",
            route: "/v1/notifications/:notificationId/read",
          }),
          params: { notificationId },
        });
      await verify({
        read: async () => {
          const stored = await testDb
            .select({ id: notifications.id, readAt: notifications.readAt })
            .from(notifications)
            .where(eq(notifications.userId, ids.userA1));
          return new Map(stored.map(({ id, readAt }) => [id, readAt !== null]));
        },
        before: new Map([
          [opened, false],
          [unopened, false],
        ]),
        refused: input(createSafeId<"notification">()),
        refusal: {
          code: 404,
          response: { message: "Notification not found" },
        },
        retry: input(opened),
        success: { unreadCount: 1 },
        after: new Map([
          [opened, true],
          [unopened, false],
        ]),
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
