import { TaggedError } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import { notifications } from "@/api/db/schema";
import { env } from "@/api/env";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import { BullMqWorker } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import { readNotificationEmailAccount } from "@/api/lib/db/account-row";
import type { NotificationEmailAccount } from "@/api/lib/db/account-row";
import {
  isTransactionalEmailConfigured,
  sendTaskAssignedEmail,
} from "@/api/lib/email/email";
import {
  isEmailNotificationKind,
  NOTIFICATION_EMAIL_QUEUE_NAME,
} from "@/api/lib/email/notification-email-queue";
import type { NotificationEmailJobData } from "@/api/lib/email/notification-email-queue";
import type { EmailSendOutcome } from "@/api/lib/email/transport";
import {
  createEmailUnsubscribeToken,
  emailUnsubscribeLinks,
} from "@/api/lib/email/unsubscribe-token";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import {
  brandPersistedNotificationId,
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { getMcpBaseUrl } from "@/api/mcp/constants";

const WORKER_CONCURRENCY = 5;

const FAILED_SINK = failureSink({
  event: "notification_email.failed",
  expected: [],
});

/** Who a notification is for, read from its row. */
export type NotificationEmailRecipient = {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
};

/** The notification as its recipient may still see it. */
export type VisibleEmailNotification = {
  kind: (typeof notifications.$inferSelect)["kind"];
  workspaceId: SafeId<"workspace"> | null;
  metadata: unknown;
};

/** One email to send, everything already decided. */
export type NotificationEmail = {
  to: string;
  lang: NonNullable<NotificationEmailAccount["locale"]>;
  actorName: string;
  appUrl: string;
  unsubscribeUrl: string;
  oneClickUnsubscribeUrl: string;
};

/** What delivery reads and sends, injected so tests run without a mail provider. */
export type NotificationEmailDeps = {
  /** The row's recipient, through the owner connection; null once it is gone. */
  readRecipient: (
    notificationId: SafeId<"notification">,
  ) => Promise<NotificationEmailRecipient | null>;
  /**
   * The notification under its recipient's membership as it stands now: null
   * once it is read, or once they cannot reach the matter it points into.
   */
  readAsRecipient: (
    recipient: NotificationEmailRecipient,
    notificationId: SafeId<"notification">,
  ) => Promise<VisibleEmailNotification | null>;
  /** Their address, language and email setting, read live. */
  readAccount: (
    userId: SafeId<"user">,
  ) => Promise<NotificationEmailAccount | undefined>;
  /** The page and one-click addresses that turn the setting off for them. */
  unsubscribeLinks: (userId: SafeId<"user">) => {
    pageUrl: string;
    oneClickUrl: string;
  };
  /** The matter a notification points into, in the app. */
  appUrl: (workspaceId: SafeId<"workspace">) => string;
  sendEmail: (email: NotificationEmail) => Promise<EmailSendOutcome>;
};

export type NotificationEmailResult =
  | {
      status: "skipped";
      reason:
        | "invalid_job"
        | "not_found"
        | "not_unread"
        | "not_emailed"
        | "no_account"
        | "turned_off"
        | "unreadable";
    }
  | { status: "sent"; outcome: EmailSendOutcome };

const notificationIdSchema = v.pipe(v.string(), v.uuid());
const taskAssignedMetadataSchema = v.object({
  actorName: v.pipe(v.string(), v.minLength(1)),
});

/**
 * Email a notification's recipient, if its kind is one that emails and their
 * email notifications setting is on.
 *
 * Replay-safe: an already-read or no-longer-visible notification sends
 * nothing, the setting is read at send time, so turning it off stops every
 * email not yet sent, and the job is one per notification.
 */
export const deliverNotificationEmail = async (
  data: NotificationEmailJobData,
  deps: NotificationEmailDeps,
): Promise<NotificationEmailResult> => {
  const parsedId = v.safeParse(notificationIdSchema, data.notificationId);
  if (!parsedId.success) {
    return { status: "skipped", reason: "invalid_job" };
  }
  const notificationId = brandPersistedNotificationId(parsedId.output);
  const recipient = await deps.readRecipient(notificationId);
  if (recipient === null) {
    return { status: "skipped", reason: "not_found" };
  }
  const visible = await deps.readAsRecipient(recipient, notificationId);
  if (visible === null) {
    return { status: "skipped", reason: "not_unread" };
  }
  if (!isEmailNotificationKind(visible.kind)) {
    return { status: "skipped", reason: "not_emailed" };
  }
  const account = await deps.readAccount(recipient.userId);
  if (account === undefined) {
    return { status: "skipped", reason: "no_account" };
  }
  if (!account.emailNotifications) {
    return { status: "skipped", reason: "turned_off" };
  }
  const metadata = v.safeParse(taskAssignedMetadataSchema, visible.metadata);
  if (!metadata.success || visible.workspaceId === null) {
    return { status: "skipped", reason: "unreadable" };
  }
  const links = deps.unsubscribeLinks(recipient.userId);
  return {
    status: "sent",
    outcome: await deps.sendEmail({
      to: account.email,
      lang: account.locale ?? "en",
      actorName: metadata.output.actorName,
      appUrl: deps.appUrl(visible.workspaceId),
      unsubscribeUrl: links.pageUrl,
      oneClickUnsubscribeUrl: links.oneClickUrl,
    }),
  };
};

class NotificationEmailUnreadableError extends TaggedError(
  "NotificationEmailUnreadableError",
)<{ message: string }> {}

/** Where the links in an email point, how they are signed, and how it is sent. */
export type NotificationEmailOptions = {
  /** The connection reads run under the recipient's row security on. */
  rlsDatabase?: Parameters<typeof createRootMembershipScopedDb>[1];
  apiBaseUrl: string;
  frontendUrl: string;
  key: Uint8Array;
  now: () => number;
  sendEmail: NotificationEmailDeps["sendEmail"];
};

/** Delivery that reads the database as the worker does. */
export const createNotificationEmailDeps = (
  db: Pick<BullMqWorkerContext["db"], "select">,
  {
    apiBaseUrl,
    frontendUrl,
    key,
    now,
    rlsDatabase,
    sendEmail,
  }: NotificationEmailOptions,
): NotificationEmailDeps => ({
  readRecipient: async (notificationId) => {
    const [row] = await db
      .select({
        userId: notifications.userId,
        organizationId: notifications.organizationId,
      })
      .from(notifications)
      .where(eq(notifications.id, notificationId))
      .limit(1);
    return row === undefined
      ? null
      : {
          userId: brandPersistedUserId(row.userId),
          organizationId: brandPersistedOrganizationId(row.organizationId),
        };
  },
  // The same row security that decides what their inbox shows decides
  // whether they are emailed, so a matter they lost since sends nothing.
  readAsRecipient: async (recipient, notificationId) =>
    await createRootMembershipScopedDb(
      recipient,
      rlsDatabase,
    )(async (tx) => {
      const [row] = await tx
        .select({
          kind: notifications.kind,
          workspaceId: notifications.workspaceId,
          metadata: notifications.metadata,
        })
        .from(notifications)
        .where(
          and(
            eq(notifications.id, notificationId),
            eq(notifications.userId, recipient.userId),
            eq(notifications.organizationId, recipient.organizationId),
            isNull(notifications.readAt),
          ),
        )
        .limit(1);
      return row ?? null;
    }),
  readAccount: async (userId: SafeId<"user">) =>
    await readNotificationEmailAccount(db, userId),
  unsubscribeLinks: (userId: SafeId<"user">) =>
    emailUnsubscribeLinks({
      apiBaseUrl,
      frontendUrl,
      token: createEmailUnsubscribeToken({
        key,
        now: now(),
        setting: "email_notifications",
        userId,
      }),
    }),
  appUrl: (workspaceId: SafeId<"workspace">) =>
    new URL(
      `/workspaces/${encodeURIComponent(workspaceId)}`,
      frontendUrl,
    ).toString(),
  sendEmail,
});

/**
 * The worker that sends notification emails. It starts with every API host
 * so the queue always drains; while email is not configured nothing is
 * enqueued, and a job left over from a configured deploy is dropped.
 */
export const initNotificationEmailWorker = ({ db }: BullMqWorkerContext) => {
  const deps = isTransactionalEmailConfigured()
    ? createNotificationEmailDeps(db, {
        apiBaseUrl: getMcpBaseUrl(),
        frontendUrl: env.FRONTEND_URL,
        key: deriveSigningKey("emailUnsubscribe"),
        now: () => Temporal.Now.instant().epochMilliseconds,
        sendEmail: async (email) => await sendTaskAssignedEmail(email),
      })
    : null;

  const worker = new BullMqWorker<NotificationEmailJobData>(
    NOTIFICATION_EMAIL_QUEUE_NAME,
    async (job) => {
      if (deps === null) {
        return;
      }
      const result = await deliverNotificationEmail(job.data, deps);
      if (result.status === "skipped" && result.reason === "unreadable") {
        observeFailure(
          new NotificationEmailUnreadableError({
            message: "A notification to email lacks its matter or its sender",
          }),
          {
            sink: FAILED_SINK,
            ctx: {
              entityId: job.data.notificationId,
              queue: NOTIFICATION_EMAIL_QUEUE_NAME,
            },
          },
        );
      }
    },
    {
      errorLog: { event: "notification_email.worker_error" },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency: WORKER_CONCURRENCY,
    },
  );

  worker.on("failed", (job, error) => {
    const exhausted =
      job === undefined || job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!exhausted) {
      return;
    }
    observeFailure(error, {
      sink: FAILED_SINK,
      ctx: {
        entityId: job?.data.notificationId ?? "",
        queue: NOTIFICATION_EMAIL_QUEUE_NAME,
      },
    });
  });

  logger.info("notification_email.worker_started", {
    concurrency: String(WORKER_CONCURRENCY),
    configured: String(deps !== null),
  });

  return {
    queues: [NOTIFICATION_EMAIL_QUEUE_NAME] as const,
    close: async () => {
      await worker.close();
    },
  };
};
