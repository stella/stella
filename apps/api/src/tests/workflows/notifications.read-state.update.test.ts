import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { notifications } from "@/api/db/schema";
import listNotifications from "@/api/handlers/notifications/list";
import markNotificationRead from "@/api/handlers/notifications/read-state/update";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  expectNoChange,
  expectRefusals,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  markNotificationRead,
  "a person marks one of their notifications read with the earlier one about the same task, their other one and a colleague's stay unread, and a second click keeps the first reading time",
  async (verify, fixture) => {
    const { people, request, ids, testDb } = await rlsActors(fixture);
    const listed = v.object({
      unreadCount: v.number(),
      items: v.array(
        v.object({ id: v.string(), readAt: v.nullable(v.string()) }),
      ),
    });
    const inbox = async (by: "intern" | "lawyer") => {
      const { items, unreadCount } = await shownBy(
        listNotifications,
        listed,
        request(listNotifications, {
          by,
          method: "GET",
          route: "/v1/notifications",
          query: {},
        }),
      );
      return { items: new Set(items), unreadCount };
    };
    const notify = async (
      by: "intern" | "lawyer",
      taskId: SafeId<"entity"> = ids.entityA1,
    ) => {
      const id = createSafeId<"notification">();
      await testDb.insert(notifications).values({
        id,
        userId: people[by].userId,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        kind: NOTIFICATION_KIND.TASK_ASSIGNED,
        metadata: { actorName: "User A1" },
        entityType: "task",
        entityId: taskId,
        idempotencyKey: `read-state:${id}`,
      });
      return { id, readAt: null };
    };
    for (const { userId } of [people.intern, people.lawyer]) {
      await testDb
        .delete(notifications)
        .where(eq(notifications.userId, userId));
    }
    // Listed as one row with the newer one, and read with it: were it left
    // unread, its task would still count.
    await notify("intern");
    const opened = await notify("intern");
    const unopened = await notify("intern", createSafeId<"entity">());
    const colleagues = await notify("lawyer");
    const input = (by: keyof typeof people) =>
      request(markNotificationRead, {
        by,
        method: "PATCH",
        route: "/v1/notifications/:notificationId/read",
        params: { notificationId: opened.id },
      });
    const read = async () => ({
      own: await inbox("intern"),
      colleague: await inbox("lawyer"),
    });
    const refusal = {
      code: 404,
      response: { message: "Notification not found" },
    };
    const colleague = { items: new Set([colleagues]), unreadCount: 1 };
    setSystemTime(new Date("2026-03-02T09:00:00Z"));
    try {
      await expectRefusals(markNotificationRead, read, [
        { input: input("stranger"), refusal },
      ]);
      await verify({
        read,
        before: {
          own: { items: new Set([opened, unopened]), unreadCount: 2 },
          colleague,
        },
        refused: input("lawyer"),
        refusal,
        retry: input("intern"),
        success: { unreadCount: 1 },
        after: {
          own: {
            items: new Set<{ id: string; readAt: string | null }>([
              { ...opened, readAt: "2026-03-02T09:00:00.000Z" },
              unopened,
            ]),
            unreadCount: 1,
          },
          colleague,
        },
      });
      setSystemTime(new Date("2026-03-02T10:00:00Z"));
      await expectNoChange(markNotificationRead, read, {
        input: input("intern"),
        value: { unreadCount: 1 },
      });
    } finally {
      setSystemTime();
    }
  },
);
