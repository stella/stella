import { asc, eq } from "drizzle-orm";
import * as v from "valibot";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { notifications } from "@/api/db/schema";
import listNotifications from "@/api/handlers/notifications/list";
import markNotificationRead from "@/api/handlers/notifications/read-state/update";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { shownBy } from "@/api/tests/helpers/rls-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  markNotificationRead,
  "reading a document's news reads its earlier mention with it and leaves the other document's unread, and both still point at their comments",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (matter) => {
      const listed = v.object({
        unreadCount: v.number(),
        items: v.array(
          v.object({
            id: v.string(),
            entityId: v.nullable(v.string()),
            unreadEventCount: v.number(),
            documentComment: v.nullable(
              v.object({
                date: v.nullable(v.string()),
                paraId: v.string(),
                propertyId: v.string(),
              }),
            ),
          }),
        ),
      });
      const {
        context,
        database,
        organizationId,
        sibling,
        target,
        userId,
        workspaceId,
      } = matter;
      const mention = async (
        entityId: SafeId<"entity">,
        paraId: string,
        createdAt: Date,
      ) => {
        const id = createSafeId<"notification">();
        const documentComment = {
          date: "2026-12-01T09:00:00Z",
          paraId,
          propertyId: createSafeId<"property">(),
        };
        await database.insert(notifications).values({
          id,
          userId,
          organizationId,
          workspaceId,
          kind: NOTIFICATION_KIND.MENTION,
          metadata: { actorName: "Eva" },
          entityType: "document",
          entityId,
          documentComment,
          idempotencyKey: `read-state:${id}`,
          createdAt,
        });
        return { id, entityId, documentComment };
      };
      const earlier = await mention(
        target.id,
        "5A3B1C2C",
        new Date("2026-12-01T09:00:00Z"),
      );
      const opened = await mention(
        target.id,
        "5A3B1C2D",
        new Date("2026-12-01T10:00:00Z"),
      );
      // Older than what is read, so only its document keeps it unread.
      const unopened = await mention(
        sibling.id,
        "5A3B1C2E",
        new Date("2026-12-01T08:00:00Z"),
      );
      const input = (notificationId: SafeId<"notification">) =>
        createTestHandlerContext<
          Parameters<typeof markNotificationRead.handler>[0]
        >({
          ...context(
            new Request(
              `https://example.test/v1/notifications/${notificationId}/read`,
              { method: "PATCH" },
            ),
            "/v1/notifications/:notificationId/read",
          ),
          params: { notificationId },
        });
      const read = async () => {
        const { items, unreadCount } = await shownBy(
          listNotifications,
          listed,
          createTestHandlerContext<
            Parameters<typeof listNotifications.handler>[0]
          >({
            ...context(
              new Request("https://example.test/v1/notifications"),
              "/v1/notifications",
            ),
            query: {},
          }),
        );
        const rows = await database
          .select({ id: notifications.id, readAt: notifications.readAt })
          .from(notifications)
          .where(eq(notifications.userId, userId))
          .orderBy(asc(notifications.id));
        return {
          items: new Set(items),
          read: rows.flatMap(({ id, readAt }) => (readAt === null ? [] : [id])),
          unreadCount,
        };
      };
      const other = { ...unopened, unreadEventCount: 1 };
      await verify({
        read,
        before: {
          items: new Set([{ ...opened, unreadEventCount: 2 }, other]),
          read: [],
          unreadCount: 2,
        },
        refused: input(createSafeId<"notification">()),
        refusal: {
          code: 404,
          response: { message: "Notification not found" },
        },
        retry: input(opened.id),
        success: { unreadCount: 1 },
        after: {
          items: new Set([{ ...opened, unreadEventCount: 0 }, other]),
          read: [earlier.id, opened.id],
          unreadCount: 1,
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
