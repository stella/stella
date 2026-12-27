import { TaggedError } from "better-result";
import type { Job } from "bullmq";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { NOTIFICATION_CHANNEL } from "@stll/api-contract/notification-preferences";

import { notifications } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { BullMqWorker } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import { readNotificationOverrides } from "@/api/lib/db/account-row";
import type { BoundedReadResult } from "@/api/lib/db/read-bounded";
import { toLiveNotification } from "@/api/lib/notifications/live-notifications";
import { readNotificationDetails } from "@/api/lib/notifications/notification-details";
import { readUnreadCountInTx } from "@/api/lib/notifications/notification-items";
import { withoutMuted } from "@/api/lib/notifications/notification-mutes";
import { notificationChannelEnabled } from "@/api/lib/notifications/notification-preferences";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  createApnsClient,
  createHttp2ApnsTransport,
  isRetryableOutcome,
} from "@/api/lib/push/apns-client";
import type {
  ApnsAlert,
  ApnsClient,
  ApnsOutcome,
} from "@/api/lib/push/apns-client";
import { readApnsCredentials } from "@/api/lib/push/apns-config";
import { createApnsProviderToken } from "@/api/lib/push/apns-provider-token";
import {
  PUSH_DELIVERY_QUEUE_NAME,
  pushTokenHash,
} from "@/api/lib/push/push-delivery-queue";
import type { PushDeliveryJobData } from "@/api/lib/push/push-delivery-queue";
import {
  listDeliverableDevices,
  removeDeadPushDevices,
} from "@/api/lib/push/push-devices";
import type { DeliverableDevice } from "@/api/lib/push/push-devices";
import { buildMobilePushPayload } from "@/api/lib/push/push-payload";
import type { PushNotificationPointer } from "@/api/lib/push/push-payload";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import {
  brandPersistedNotificationId,
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";

const WORKER_CONCURRENCY = 10;

const REJECTED_SINK = failureSink({
  event: "push_delivery.rejected",
  expected: [],
});
const FAILED_SINK = failureSink({
  event: "push_delivery.failed",
  expected: [],
});

/** Who a notification is for, read from its row. */
export type PushRecipient = {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
};

/** What delivery reads and writes, injected so tests run without a gateway. */
export type PushDeliveryDeps = {
  /**
   * The row's recipient, through the owner connection, and whether they
   * still take its kind by push and have not silenced what it is about; null
   * when it is gone.
   */
  readRecipient: (
    notificationId: SafeId<"notification">,
  ) => Promise<(PushRecipient & { pushEnabled: boolean }) | null>;
  /**
   * The notification as its recipient sees it now, with their unread count:
   * null once it is read, or once they cannot reach the matter it points into.
   */
  readAsRecipient: (
    recipient: PushRecipient,
    notificationId: SafeId<"notification">,
  ) => Promise<{
    notification: PushNotificationPointer;
    unreadCount: number;
  } | null>;
  /** The recipient's devices, or an overflow past the per-person cap. */
  listDevices: (
    recipient: PushRecipient,
  ) => Promise<BoundedReadResult<DeliverableDevice>>;
  removeDevices: (
    recipient: PushRecipient,
    devices: readonly DeliverableDevice[],
  ) => Promise<number>;
  send: (alert: ApnsAlert) => Promise<ApnsOutcome>;
};

export type PushDeliveryResult =
  | {
      status: "skipped";
      reason:
        | "invalid_job"
        | "not_found"
        | "not_unread"
        | "turned_off"
        | "no_devices"
        | "too_many_devices";
    }
  | {
      status: "sent";
      /** Hashes of the tokens reached by this attempt or an earlier one. */
      deliveredTokenHashes: string[];
      /** Devices APNs called dead, now removed. */
      removed: number;
      /** Devices worth another attempt. */
      retryable: number;
      /** Alerts APNs refused for a reason a retry would not change. */
      rejected: { reason: string; status: number }[];
    };

const notificationIdSchema = v.pipe(v.string(), v.uuid());

/**
 * Alert a notification's recipient on each device they registered in the
 * notification's organization.
 *
 * Replay-safe: an already-read or no-longer-visible notification sends
 * nothing, tokens an earlier attempt reached are skipped, and every alert
 * carries the notification id as its collapse id, so a device that does see
 * it twice shows it once.
 */
export const deliverPushNotification = async (
  data: PushDeliveryJobData,
  deps: PushDeliveryDeps,
): Promise<PushDeliveryResult> => {
  const parsedId = v.safeParse(notificationIdSchema, data.notificationId);
  if (!parsedId.success) {
    return { status: "skipped", reason: "invalid_job" };
  }
  const notificationId = brandPersistedNotificationId(parsedId.output);
  const recipient = await deps.readRecipient(notificationId);
  if (recipient === null) {
    return { status: "skipped", reason: "not_found" };
  }
  // Checked again at send time: push turned off, or the item silenced, while the job waited, or
  // between retries, sends nothing.
  if (!recipient.pushEnabled) {
    return { status: "skipped", reason: "turned_off" };
  }
  const visible = await deps.readAsRecipient(recipient, notificationId);
  if (visible === null) {
    return { status: "skipped", reason: "not_unread" };
  }
  const alreadyDelivered = new Set(data.deliveredTokenHashes);
  const listed = await deps.listDevices(recipient);
  if (listed.type === "overflow") {
    return { status: "skipped", reason: "too_many_devices" };
  }
  const devices = listed.rows.filter(
    (device) => !alreadyDelivered.has(pushTokenHash(device.token)),
  );
  if (devices.length === 0) {
    return { status: "skipped", reason: "no_devices" };
  }

  const outcomes = await Promise.all(
    devices.map(async (device) => ({
      device,
      outcome: await deps.send({
        environment: device.environment,
        token: device.token,
        bundleId: device.bundleId,
        collapseId: visible.notification.id,
        payload: buildMobilePushPayload({
          notification: visible.notification,
          locale: device.locale,
          unreadCount: visible.unreadCount,
        }),
      }),
    })),
  );

  const gone = outcomes
    .filter(({ outcome }) => outcome.type === "device_gone")
    .map(({ device }) => device);
  const removed = await deps.removeDevices(recipient, gone);
  return {
    status: "sent",
    deliveredTokenHashes: [
      ...alreadyDelivered,
      ...outcomes
        .filter(({ outcome }) => outcome.type === "delivered")
        .map(({ device }) => pushTokenHash(device.token)),
    ],
    removed,
    retryable: outcomes.filter(({ outcome }) => isRetryableOutcome(outcome))
      .length,
    rejected: outcomes.flatMap(({ outcome }) =>
      outcome.type === "rejected"
        ? [{ reason: outcome.reason, status: outcome.status }]
        : [],
    ),
  };
};

/** Some devices are worth another attempt; BullMQ backs off and retries. */
class PushDeliveryRetryError extends TaggedError("PushDeliveryRetryError")<{
  message: string;
}> {}

/** APNs refused an alert in a way a retry would not change. */
class PushDeliveryRejectedError extends TaggedError(
  "PushDeliveryRejectedError",
)<{
  message: string;
  reason: string;
  status: number;
}> {}

/** Delivery that reads the database as the worker does. */
export const createPushDeliveryDeps = (
  db: BullMqWorkerContext["db"],
  client: Pick<ApnsClient, "send">,
): PushDeliveryDeps => ({
  readRecipient: async (notificationId) => {
    const [row] = await db
      .select({
        userId: notifications.userId,
        organizationId: notifications.organizationId,
        kind: notifications.kind,
        entityType: notifications.entityType,
        entityId: notifications.entityId,
      })
      .from(notifications)
      .where(eq(notifications.id, notificationId))
      .limit(1);
    const live = row === undefined ? null : toLiveNotification(row);
    if (live === null) {
      return null;
    }
    const userId = brandPersistedUserId(live.userId);
    const overrides = await readNotificationOverrides(db, [userId]);
    return {
      userId,
      organizationId: brandPersistedOrganizationId(live.organizationId),
      pushEnabled:
        notificationChannelEnabled(
          overrides.get(userId) ?? {},
          live.kind,
          NOTIFICATION_CHANNEL.PUSH,
        ) && (await withoutMuted(db, [{ ...live, userId }])).length > 0,
    };
  },
  // Read under the recipient's membership as it stands now: the same row
  // security that decides what their inbox shows decides whether they are
  // alerted, so a matter they lost since the notification was filed sends
  // nothing.
  readAsRecipient: async (recipient, notificationId) =>
    await createRootMembershipScopedDb(recipient)(async (tx) => {
      const unread = and(
        eq(notifications.userId, recipient.userId),
        eq(notifications.organizationId, recipient.organizationId),
        isNull(notifications.readAt),
      );
      const [row] = await tx
        .select({
          id: notifications.id,
          kind: notifications.kind,
          metadata: notifications.metadata,
          organizationId: notifications.organizationId,
          workspaceId: notifications.workspaceId,
          entityType: notifications.entityType,
          entityId: notifications.entityId,
          commentId: notifications.commentId,
          documentComment: notifications.documentComment,
        })
        .from(notifications)
        .where(and(eq(notifications.id, notificationId), unread))
        .limit(1);
      const live = row === undefined ? null : toLiveNotification(row);
      if (live === null) {
        return null;
      }
      const { metadata, ...pointer } = live;
      return {
        notification: {
          ...pointer,
          details: await readNotificationDetails(tx, {
            ...pointer,
            metadata,
            organizationId: recipient.organizationId,
          }),
        },
        // The badge counts what the inbox shows.
        unreadCount: await readUnreadCountInTx(tx, recipient),
      };
    }),
  listDevices: async (recipient) => await listDeliverableDevices(db, recipient),
  removeDevices: async (recipient, devices) =>
    await removeDeadPushDevices(db, { devices, userId: recipient.userId }),
  send: async (alert) => await client.send(alert),
});

const reportRejections = (
  job: Job<PushDeliveryJobData>,
  rejected: readonly { reason: string; status: number }[],
) => {
  const first = rejected.at(0);
  if (first === undefined) {
    return;
  }
  observeFailure(
    new PushDeliveryRejectedError({
      message: "APNs refused a push alert",
      reason: first.reason,
      status: first.status,
    }),
    {
      sink: REJECTED_SINK,
      ctx: {
        entityId: job.data.notificationId,
        queue: PUSH_DELIVERY_QUEUE_NAME,
      },
    },
  );
};

/**
 * The worker that sends alerts. It starts with every API host so the queue
 * always drains; with APNs unconfigured nothing is enqueued, and a job left
 * over from a configured deploy is dropped rather than sent.
 */
export const initPushDeliveryWorker = ({ db }: BullMqWorkerContext) => {
  const credentials = readApnsCredentials();
  const client =
    credentials === null
      ? null
      : createApnsClient({
          transport: createHttp2ApnsTransport(),
          providerToken: createApnsProviderToken({ credentials }),
        });
  const deps = client === null ? null : createPushDeliveryDeps(db, client);

  const worker = new BullMqWorker<PushDeliveryJobData>(
    PUSH_DELIVERY_QUEUE_NAME,
    async (job) => {
      if (deps === null) {
        return;
      }
      const result = await deliverPushNotification(job.data, deps);
      if (result.status !== "sent") {
        if (result.reason === "too_many_devices") {
          logger.warn("push_delivery.too_many_devices", {
            notificationId: job.data.notificationId,
          });
        }
        return;
      }
      reportRejections(job, result.rejected);
      if (result.retryable > 0) {
        // Record who has the alert before failing the attempt, so the retry
        // reaches only the devices still owed it.
        await job.updateData({
          ...job.data,
          deliveredTokenHashes: result.deliveredTokenHashes,
        });
        throw new PushDeliveryRetryError({
          message: "Some devices could not be reached yet",
        });
      }
    },
    {
      errorLog: { event: "push_delivery.worker_error" },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency: WORKER_CONCURRENCY,
    },
  );

  worker.on("failed", (job, error) => {
    const notificationId = job?.data.notificationId ?? "";
    const exhausted =
      job === undefined || job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!exhausted && error instanceof PushDeliveryRetryError) {
      logger.info("push_delivery.retrying", {
        notificationId,
        attemptsMade: String(job.attemptsMade),
      });
      return;
    }
    observeFailure(error, {
      sink: FAILED_SINK,
      ctx: { entityId: notificationId, queue: PUSH_DELIVERY_QUEUE_NAME },
    });
  });

  logger.info("push_delivery.worker_started", {
    concurrency: String(WORKER_CONCURRENCY),
    configured: String(client !== null),
  });

  return {
    queues: [PUSH_DELIVERY_QUEUE_NAME] as const,
    close: async () => {
      await worker.close();
      client?.close();
    },
  };
};
