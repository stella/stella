import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { timerActivityDevices } from "@/api/db/schema";
import startTimer from "@/api/handlers/time-timers/start";
import { initTimerActivityWorker } from "@/api/lib/push/timer-activity-worker";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPhoneDelivery } from "@/api/tests/helpers/phone-delivery";
import { withTimerWorkflow } from "@/api/tests/helpers/timer-workflow";

const shownSchema = v.object({
  title: v.string(),
  detail: v.string(),
  running: v.boolean(),
});
const receivedSchema = v.object({
  aps: v.object({
    event: v.string(),
    "content-state": v.object({
      props: v.pipe(v.string(), v.parseJson(), shownSchema),
    }),
  }),
});

testPhoneDelivery(
  "timer-activity-updates",
  "a timer started on the web starts its activity on the person's phone",
  initTimerActivityWorker,
  async (sentTo, databaseUrl) => {
    await withTimerWorkflow(
      databaseUrl,
      async ({ db, context, organizationId, userId, paused }) => {
        const startToken = Bun.randomUUIDv7().replaceAll("-", "").repeat(2);
        await db.insert(timerActivityDevices).values({
          userId,
          deviceId: Bun.randomUUIDv7(),
          organizationId,
          environment: "production",
          bundleId: "app.stll.mobile",
          locale: "en",
          link: "app.stll://timers",
          details: true,
          startToken,
          sequence: 1,
        });
        const description = "Call with the landlord";
        await startTimer.handler(
          createTestHandlerContext<Parameters<typeof startTimer.handler>[0]>({
            ...context("POST", "owner", { organizationPath: "/start" }),
            body: { matterId: paused.workspaceId, description },
          }),
        );

        const { body, headers, origin, path } = await sentTo(startToken);
        const { aps } = v.parse(receivedSchema, JSON.parse(body));
        deepStrictEqual(
          {
            origin,
            path,
            topic: headers["apns-topic"],
            pushType: headers["apns-push-type"],
            event: aps.event,
            shown: aps["content-state"].props,
          },
          {
            origin: "https://api.push.apple.com",
            path: `/3/device/${startToken}`,
            topic: "app.stll.mobile.push-type.liveactivity",
            pushType: "liveactivity",
            event: "start",
            shown: {
              title: description,
              detail: "Lease review",
              running: true,
            },
          },
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
