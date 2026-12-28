import { Queue } from "bullmq";
import { describe, expect, test } from "bun:test";

import { compareCodeUnit } from "@stll/collation";

import { createSafeId } from "@/api/lib/branded-types";
import {
  enqueueNotificationEmails,
  NOTIFICATION_EMAIL_DELAY_MS,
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

  test("an email waits in the queue, and keeps its due time across a restart", async () => {
    const prefix = `notification-email-probe-${Bun.randomUUIDv7()}`;
    const open = () =>
      new Queue<NotificationEmailJobData>(NOTIFICATION_EMAIL_QUEUE_NAME, {
        connection: createBullMqConnection({
          storeClass: "durable-coordination",
        }),
        prefix,
      });
    const id = createSafeId<"notification">();
    const before = open();
    await enqueueNotificationEmails([id], before);
    const queued = await before.getDelayed();
    // The process that queued it ends.
    await before.close();
    const after = open();
    try {
      const waiting = await after.getDelayed();
      expect(
        waiting.map(({ data, delay, timestamp }) => ({
          data,
          delay,
          timestamp,
        })),
      ).toEqual([
        {
          data: { notificationId: id },
          delay: NOTIFICATION_EMAIL_DELAY_MS,
          timestamp: queued.at(0)?.timestamp ?? 0,
        },
      ]);
      expect(await after.getWaitingCount()).toBe(0);
    } finally {
      await after.obliterate({ force: true });
      await after.close();
    }
  });
});
