import { Queue } from "bullmq";
import { describe, expect, test } from "bun:test";

import { compareCodeUnit } from "@stll/collation";

import { createSafeId } from "@/api/lib/branded-types";
import {
  enqueueNotificationEmails,
  NOTIFICATION_EMAIL_QUEUE_NAME,
  notificationEmailJobId,
} from "@/api/lib/email/notification-email-queue";
import type { NotificationEmailJobData } from "@/api/lib/email/notification-email-queue";
import { createBullMqConnection } from "@/api/lib/redis-client";

const enabled = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";

describe.skipIf(!enabled)("notification email queue over Valkey", () => {
  test("a notification enqueued again, or twice at once, is one job", async () => {
    const queue = new Queue<NotificationEmailJobData>(
      NOTIFICATION_EMAIL_QUEUE_NAME,
      {
        connection: createBullMqConnection({
          storeClass: "durable-coordination",
        }),
        prefix: `notification-email-probe-${Bun.randomUUIDv7()}`,
      },
    );
    try {
      const first = createSafeId<"notification">();
      const second = createSafeId<"notification">();
      await enqueueNotificationEmails([first, first, second], queue);
      await enqueueNotificationEmails([first], queue);

      const jobs = await queue.getJobs(["waiting", "delayed", "active"]);
      expect(jobs.map(({ id }) => id ?? "").toSorted(compareCodeUnit)).toEqual(
        [
          notificationEmailJobId(first),
          notificationEmailJobId(second),
        ].toSorted(compareCodeUnit),
      );
      expect(
        jobs.map(({ data }) => data.notificationId).toSorted(compareCodeUnit),
      ).toEqual([first, second].toSorted(compareCodeUnit));
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });
});
