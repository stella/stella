import type { Queue } from "bullmq";

import { NOTIFICATION_EMAIL_DELAY_SECONDS } from "@stll/api-contract/notifications";
import { chunk } from "@stll/concurrency/chunk";

import { env } from "@/api/env";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { createLazyBullMqQueue } from "@/api/lib/bullmq-queue";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { isTransactionalEmailConfigured } from "@/api/lib/email/email";
import { withTimeout } from "@/api/lib/with-timeout";

export const NOTIFICATION_EMAIL_QUEUE_NAME = "notification-emails";
const NOTIFICATION_EMAIL_JOB_NAME = "send";

/** Only a local or end-to-end stack may shorten it: elsewhere the API refuses to start. */
export const NOTIFICATION_EMAIL_DELAY_MS =
  (env.E2E_NOTIFICATION_EMAIL_DELAY_SECONDS ??
    NOTIFICATION_EMAIL_DELAY_SECONDS) * 1000;

/** Jobs per `addBulk`. */
const ENQUEUE_BATCH_SIZE = 100;
const QUEUE_OPERATION_TIMEOUT_MS = 2000;

/**
 * One notification to email its recipient about. A notification has exactly
 * one recipient, so naming it names both; the worker reads the recipient and
 * their settings from the database, never from the job.
 */
export type NotificationEmailJobData = {
  notificationId: string;
  /**
   * The claim of an earlier attempt, if the mail service refused the email and
   * the claim could not be given back: this job may take it over.
   */
  refusedClaim?: TimestampCasToken;
};

/**
 * Retries back off from thirty seconds; five attempts span about fifteen
 * minutes. Finished jobs are kept for a day, so a second enqueue of the same
 * notification is a no-op; the claim on its row stops one after that.
 */
const NOTIFICATION_EMAIL_JOB_ATTEMPTS = 5;

const getQueue = createLazyBullMqQueue<NotificationEmailJobData>({
  name: NOTIFICATION_EMAIL_QUEUE_NAME,
  connectionOptions: {
    connectionTimeout: QUEUE_OPERATION_TIMEOUT_MS,
    enableOfflineQueue: false,
  },
  defaultJobOptions: {
    attempts: NOTIFICATION_EMAIL_JOB_ATTEMPTS,
    backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: { age: 24 * 60 * 60, count: 10_000 },
    removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
  },
});

/** One job per notification (and so per recipient); a repeat enqueue is ignored. */
export const notificationEmailJobId = (notificationId: string): string =>
  createBullMqJobId(notificationId, NOTIFICATION_EMAIL_JOB_NAME);

export type NotificationEmailQueue = Pick<
  Queue<NotificationEmailJobData>,
  "addBulk"
>;

export const enqueueNotificationEmails = async (
  notificationIds: readonly SafeId<"notification">[],
  queue: NotificationEmailQueue = getQueue(),
): Promise<void> => {
  for (const batch of chunk(
    [...new Set(notificationIds)],
    ENQUEUE_BATCH_SIZE,
  )) {
    await withTimeout(
      async () =>
        await queue.addBulk(
          batch.map((notificationId) => ({
            name: NOTIFICATION_EMAIL_JOB_NAME,
            data: { notificationId },
            opts: {
              delay: NOTIFICATION_EMAIL_DELAY_MS,
              jobId: notificationEmailJobId(notificationId),
            },
          })),
        ),
      {
        label: "notification-email.enqueue",
        timeoutMs: QUEUE_OPERATION_TIMEOUT_MS,
      },
    );
  }
};

type ScheduleNotificationEmailsOptions = {
  configured?: () => boolean;
  enqueue?: (ids: readonly SafeId<"notification">[]) => Promise<void>;
};

/**
 * Queue emails for notifications whose transaction has committed.
 *
 * Fire and forget, like push: the in-app notification is the record, so a
 * queue outage is captured and never fails or delays the write that filed
 * it. Nothing is queued while this deployment cannot send email.
 */
export const scheduleNotificationEmails = (
  notificationIds: readonly SafeId<"notification">[],
  {
    configured = isTransactionalEmailConfigured,
    enqueue = enqueueNotificationEmails,
  }: ScheduleNotificationEmailsOptions = {},
): void => {
  if (notificationIds.length === 0 || !configured()) {
    return;
  }
  detached(async () => enqueue(notificationIds), "notification-email.enqueue");
};
