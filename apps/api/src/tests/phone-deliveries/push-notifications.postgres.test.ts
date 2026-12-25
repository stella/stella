import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import {
  MOBILE_PUSH_DATA_KEY,
  mobilePushDataSchema,
} from "@stll/api-contract/mobile-push";
import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { entities, pushDevices } from "@/api/db/schema";
import addAssignee from "@/api/handlers/tasks/assignees/add";
import { createSafeId } from "@/api/lib/branded-types";
import { TASK_ASSIGNEE_ROLE, TASK_STATUS } from "@/api/lib/entity-constants";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import { initPushDeliveryWorker } from "@/api/lib/push/push-delivery-worker";
import { withBillingWorkflow } from "@/api/tests/helpers/billing-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPhoneDelivery } from "@/api/tests/helpers/phone-delivery";

const receivedSchema = v.object({
  aps: v.object({
    alert: v.object({ title: v.string(), subtitle: v.string() }),
    badge: v.number(),
  }),
  [MOBILE_PUSH_DATA_KEY]: mobilePushDataSchema,
});

testPhoneDelivery(
  "push-notifications",
  "a task assigned to a colleague alerts the colleague's phone",
  initPushDeliveryWorker,
  async (sentTo, databaseUrl) => {
    await withBillingWorkflow(
      databaseUrl,
      "time-entries",
      async ({
        db,
        context,
        scopedRead,
        organizationId,
        workspaceId,
        memberId,
      }) => {
        const taskId = createSafeId<"entity">();
        const versionId = createSafeId<"entityVersion">();
        await scopedRead(async (tx) => {
          await tx.insert(entities).values({
            id: taskId,
            workspaceId,
            kind: "task",
            status: TASK_STATUS.OPEN,
            name: "Check agreement",
          });
          await insertEntityVersion(tx, {
            workspaceId,
            id: versionId,
            entityId: taskId,
            versionNumber: 1,
          });
          await tx
            .update(entities)
            .set({ currentVersionId: versionId })
            .where(eq(entities.id, taskId));
        });
        const token = Bun.randomUUIDv7().replaceAll("-", "").repeat(2);
        await db.insert(pushDevices).values({
          userId: memberId,
          organizationId,
          platform: "ios",
          token,
          environment: "production",
          bundleId: "app.stll.mobile",
          appVersion: "1.0.0",
          locale: "en",
        });
        await addAssignee.handler(
          createTestHandlerContext<Parameters<typeof addAssignee.handler>[0]>({
            ...context("POST", "owner"),
            request: new Request(
              `https://example.test/v1/tasks/${workspaceId}/assignees`,
              { method: "POST" },
            ),
            route: "/v1/tasks/:workspaceId/assignees",
            body: {
              taskId,
              userId: memberId,
              role: TASK_ASSIGNEE_ROLE.ASSIGNEE,
            },
          }),
        );

        const { body, headers, origin, path } = await sentTo(token);
        const { aps, [MOBILE_PUSH_DATA_KEY]: pointer } = v.parse(
          receivedSchema,
          JSON.parse(body),
        );
        deepStrictEqual(
          {
            origin,
            path,
            topic: headers["apns-topic"],
            pushType: headers["apns-push-type"],
            title: aps.alert.title,
            subtitle: aps.alert.subtitle,
            badge: aps.badge,
            kind: pointer.kind,
            organizationId: pointer.organizationId,
            workspaceId: pointer.workspaceId,
            entityId: pointer.entityId,
          },
          {
            origin: "https://api.push.apple.com",
            path: `/3/device/${token}`,
            topic: "app.stll.mobile",
            pushType: "alert",
            title: "Check agreement",
            subtitle: "Lease review",
            badge: 1,
            kind: NOTIFICATION_KIND.TASK_ASSIGNED,
            organizationId,
            workspaceId,
            entityId: taskId,
          },
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
