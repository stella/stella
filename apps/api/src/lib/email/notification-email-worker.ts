import { panic, Result, TaggedError } from "better-result";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { NOTIFICATION_CHANNEL } from "@stll/api-contract/notification-preferences";
import { NOTIFICATION_ENTITY_TYPE } from "@stll/api-contract/notifications";
import type {
  DocumentCommentRef,
  NotificationKind,
} from "@stll/api-contract/notifications";
import { Temporal } from "@stll/time";
import { isNotificationEmailKind } from "@stll/transactional/emails/notification";
import type { NotificationEmailKind } from "@stll/transactional/emails/notification";
import type { NotificationDetails } from "@stll/transactional/push/notification-details";

import {
  chatThreads,
  entities,
  flowRuns,
  notifications,
  reportExports,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { env } from "@/api/env";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import { BullMqWorker } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import { readNotificationEmailAccount } from "@/api/lib/db/account-row";
import type { NotificationEmailAccount } from "@/api/lib/db/account-row";
import {
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  isTransactionalEmailConfigured,
  sendNotificationEmail,
} from "@/api/lib/email/email";
import { emailWasNotAccepted } from "@/api/lib/email/not-accepted";
import { notificationAppPath } from "@/api/lib/email/notification-app-path";
import type { NotificationDestination } from "@/api/lib/email/notification-app-path";
import { NOTIFICATION_EMAIL_QUEUE_NAME } from "@/api/lib/email/notification-email-queue";
import type { NotificationEmailJobData } from "@/api/lib/email/notification-email-queue";
import type { EmailSendOutcome } from "@/api/lib/email/transport";
import {
  createEmailUnsubscribeToken,
  emailUnsubscribeLinks,
} from "@/api/lib/email/unsubscribe-token";
import { LIMITS } from "@/api/lib/limits";
import { readNotificationDetails } from "@/api/lib/notifications/notification-details";
import { notificationChannelEnabled } from "@/api/lib/notifications/notification-preferences";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import {
  brandPersistedChatThreadId,
  brandPersistedEntityId,
  brandPersistedFlowRunId,
  brandPersistedNotificationId,
  brandPersistedOrganizationId,
  brandPersistedReportExportId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { findExtractionFileFieldRow } from "@/api/lib/search/types";
import { getMcpBaseUrl } from "@/api/mcp/constants";

const WORKER_CONCURRENCY = 5;

const FAILED_SINK = failureSink({
  event: "notification_email.failed",
  expected: [],
});
const UNCERTAIN_SINK = failureSink({
  event: "notification_email.uncertain",
  expected: [],
});

/** Who a notification is for, read from its row. */
type NotificationEmailRecipient = {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
};

/** The notification as its recipient may still see it. */
type VisibleEmailNotification = {
  kind: NotificationKind;
  /** What it is about, as the recipient may see it now; null when kept out. */
  details: NotificationDetails;
} & NotificationDestination;

/** One email to send, everything already decided. */
export type NotificationEmail = {
  to: string;
  lang: NonNullable<NotificationEmailAccount["locale"]>;
  kind: NotificationEmailKind;
  appUrl: string;
  unsubscribeUrl: string;
  oneClickUnsubscribeUrl: string;
  details: NotificationDetails;
};

/** What delivery reads and sends, injected so tests run without a mail provider. */
export type NotificationEmailDeps = {
  /** The row's recipient, through the owner connection; null once it is gone. */
  readRecipient: (
    notificationId: SafeId<"notification">,
  ) => Promise<NotificationEmailRecipient | null>;
  /**
   * The notification under its recipient's membership as it stands now: null
   * once it is read or its comment is deleted, once they cannot open what it
   * points at, or once that is a document without a file.
   */
  readAsRecipient: (
    recipient: NotificationEmailRecipient,
    notificationId: SafeId<"notification">,
  ) => Promise<VisibleEmailNotification | null>;
  /** Their address, language and notification preferences, read live. */
  readAccount: (
    userId: SafeId<"user">,
  ) => Promise<NotificationEmailAccount | undefined>;
  /** The page and one-click addresses that turn this kind's email off. */
  unsubscribeLinks: (
    userId: SafeId<"user">,
    kind: NotificationKind,
  ) => {
    pageUrl: string;
    oneClickUrl: string;
  };
  /** Where a notification points, in the app; null when it cannot point. */
  appUrl: (destination: NotificationDestination) => string | null;
  /**
   * Takes the email for this worker, while the notification is still unread
   * and theirs to see, and answers with its claim; null when it is not, or
   * another worker took it. `refusedClaim` is a claim this job made before
   * and may take over.
   */
  claim: (
    recipient: NotificationEmailRecipient,
    notificationId: SafeId<"notification">,
    refusedClaim: TimestampCasToken | undefined,
  ) => Promise<TimestampCasToken | null>;
  /** Gives back this worker's own claim, and no other. */
  release: (
    notificationId: SafeId<"notification">,
    claim: TimestampCasToken,
  ) => Promise<void>;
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
        | "unverified"
        | "turned_off"
        | "unreadable"
        // Read or out of reach a moment ago, or taken by an earlier attempt.
        | "not_claimed"
        // The transport holds a delivery refusal for the address.
        | "suppressed";
    }
  | {
      status: "sent";
      outcome: Exclude<EmailSendOutcome, { type: "skipped" }>;
    }
  /** The mail service may have taken it, so it is not sent again. */
  | { status: "uncertain"; error: unknown };

/** The mail service did not take the email; a later attempt sends it. */
class NotificationEmailRefusedError extends TaggedError(
  "NotificationEmailRefusedError",
)<{
  message: string;
  cause: unknown;
  /** The claim the row still holds because giving it back failed. */
  heldClaim: TimestampCasToken | undefined;
}> {}

const notificationIdSchema = v.pipe(v.string(), v.uuid());

/**
 * Email a notification's recipient, if they take its kind by email.
 *
 * Everything is read when the email goes out: an already-read or
 * no-longer-visible notification sends nothing, and turning the kind off stops
 * every email not yet sent.
 *
 * At most once: the row is claimed before the mail service is called, so a
 * repeated job and two workers racing send one email. Only a message the
 * service certainly did not take is given back and tried again; a process
 * that ends in between leaves it unsent, and the inbox still has the news.
 */
export const deliverNotificationEmail = async (
  data: NotificationEmailJobData,
  deps: NotificationEmailDeps,
): Promise<Result<NotificationEmailResult, NotificationEmailRefusedError>> => {
  const parsedId = v.safeParse(notificationIdSchema, data.notificationId);
  if (!parsedId.success) {
    return Result.ok({ status: "skipped", reason: "invalid_job" });
  }
  const notificationId = brandPersistedNotificationId(parsedId.output);
  const recipient = await deps.readRecipient(notificationId);
  if (recipient === null) {
    return Result.ok({ status: "skipped", reason: "not_found" });
  }
  const visible = await deps.readAsRecipient(recipient, notificationId);
  if (visible === null) {
    return Result.ok({ status: "skipped", reason: "not_unread" });
  }
  if (!isNotificationEmailKind(visible.kind)) {
    return Result.ok({ status: "skipped", reason: "not_emailed" });
  }
  const account = await deps.readAccount(recipient.userId);
  if (account === undefined) {
    return Result.ok({ status: "skipped", reason: "no_account" });
  }
  // An address nobody proved is theirs never receives what a notification
  // is about.
  if (!account.emailVerified) {
    return Result.ok({ status: "skipped", reason: "unverified" });
  }
  if (
    !notificationChannelEnabled(
      account.notificationOverrides,
      visible.kind,
      NOTIFICATION_CHANNEL.EMAIL,
    )
  ) {
    return Result.ok({ status: "skipped", reason: "turned_off" });
  }
  const appUrl = deps.appUrl(visible);
  if (appUrl === null) {
    return Result.ok({ status: "skipped", reason: "unreadable" });
  }
  const links = deps.unsubscribeLinks(recipient.userId, visible.kind);
  const email: NotificationEmail = {
    to: account.email,
    lang: account.locale ?? "en",
    kind: visible.kind,
    appUrl,
    unsubscribeUrl: links.pageUrl,
    oneClickUnsubscribeUrl: links.oneClickUrl,
    details: visible.details,
  };
  const claim = await deps.claim(recipient, notificationId, data.refusedClaim);
  if (claim === null) {
    return Result.ok({ status: "skipped", reason: "not_claimed" });
  }
  const sent = await Result.tryPromise({
    try: async () => await deps.sendEmail(email),
    catch: (error) => error,
  });
  if (Result.isError(sent)) {
    if (!emailWasNotAccepted(sent.error)) {
      return Result.ok({ status: "uncertain", error: sent.error });
    }
    const released = await Result.tryPromise({
      try: async () => await deps.release(notificationId, claim),
      catch: (error) => error,
    });
    return Result.err(
      new NotificationEmailRefusedError({
        message: "The mail service did not take the email",
        cause: sent.error,
        heldClaim: released.isErr() ? claim : undefined,
      }),
    );
  }
  const outcome = sent.value;
  return Result.ok(
    outcome.type === "skipped"
      ? { status: "skipped", reason: "suppressed" }
      : { status: "sent", outcome },
  );
};

class NotificationEmailUnreadableError extends TaggedError(
  "NotificationEmailUnreadableError",
)<{
  message: string;
}> {}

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

type DocumentPointer = {
  documentComment: DocumentCommentRef | null;
  workspaceId: SafeId<"workspace"> | null;
  entityId: string | null;
};

/**
 * The file a notification points at in a document's current version, as `tx`
 * may see it: the one the comment is in, else the primary one. Null when the
 * document is gone, out of reach or holds no such file.
 */
const currentDocumentFieldId = async (
  tx: Transaction,
  { documentComment, entityId, workspaceId }: DocumentPointer,
): Promise<SafeId<"field"> | null> => {
  if (entityId === null || workspaceId === null) {
    return null;
  }
  const document = await tx.query.entities.findFirst({
    where: {
      id: { eq: brandPersistedEntityId(entityId) },
      workspaceId: { eq: workspaceId },
    },
    columns: { id: true },
    with: {
      currentVersion: {
        columns: { id: true },
        with: {
          fields: {
            columns: { id: true, propertyId: true, content: true },
            // Ascending id is creation order, which the file choice needs.
            orderBy: { id: "asc" },
            limit: LIMITS.propertiesCount,
          },
        },
      },
    },
  });
  const version = document?.currentVersion;
  if (!version) {
    return null;
  }
  const fields =
    documentComment === null
      ? version.fields
      : version.fields.filter(
          ({ propertyId }) => propertyId === documentComment.propertyId,
        );
  return findExtractionFileFieldRow(fields)?.id ?? null;
};

type NotificationPointer = Pick<
  NotificationDestination,
  "entityId" | "entityType"
> & { workspaceId: SafeId<"workspace"> | null };

/** Whether `tx` may see what a notification points at; one that points at nothing hides nothing. */
const pointedItemVisible = async (
  tx: Transaction,
  { entityId, entityType, workspaceId }: NotificationPointer,
): Promise<boolean> => {
  if (entityType === null || entityId === null) {
    return true;
  }
  if (entityType === NOTIFICATION_ENTITY_TYPE.CHAT_THREAD) {
    return (
      (await tx.$count(
        chatThreads,
        eq(chatThreads.id, brandPersistedChatThreadId(entityId)),
      )) > 0
    );
  }
  // Everything else lives in a matter, gone when the row no longer names it.
  if (workspaceId === null) {
    return false;
  }
  switch (entityType) {
    case NOTIFICATION_ENTITY_TYPE.DOCUMENT:
    case NOTIFICATION_ENTITY_TYPE.ENTITY:
    case NOTIFICATION_ENTITY_TYPE.TASK:
      return (
        (await tx.$count(
          entities,
          and(
            eq(entities.id, brandPersistedEntityId(entityId)),
            eq(entities.workspaceId, workspaceId),
          ),
        )) > 0
      );
    case NOTIFICATION_ENTITY_TYPE.FLOW_RUN:
      return (
        (await tx.$count(
          flowRuns,
          and(
            eq(flowRuns.id, brandPersistedFlowRunId(entityId)),
            eq(flowRuns.workspaceId, workspaceId),
          ),
        )) > 0
      );
    case NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT:
      return (
        (await tx.$count(
          reportExports,
          and(
            eq(reportExports.id, brandPersistedReportExportId(entityId)),
            eq(reportExports.workspaceId, workspaceId),
          ),
        )) > 0
      );
    default:
      entityType satisfies never;
      return panic("Unknown notification entity type", { entityType });
  }
};

/** Delivery that reads the database as the worker does. */
export const createNotificationEmailDeps = (
  db: Pick<BullMqWorkerContext["db"], "select" | "update">,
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
          metadata: notifications.metadata,
          workspaceId: notifications.workspaceId,
          entityType: notifications.entityType,
          entityId: notifications.entityId,
          commentId: notifications.commentId,
          documentComment: notifications.documentComment,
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
      if (row === undefined) {
        return null;
      }
      const { metadata, ...pointer } = row;
      if (!(await pointedItemVisible(tx, pointer))) {
        return null;
      }
      const pointsAtDocument =
        pointer.entityType === NOTIFICATION_ENTITY_TYPE.DOCUMENT;
      const documentFieldId = pointsAtDocument
        ? await currentDocumentFieldId(tx, pointer)
        : null;
      if (pointsAtDocument && documentFieldId === null) {
        return null;
      }
      return {
        ...pointer,
        documentFieldId,
        details: await readNotificationDetails(tx, {
          ...pointer,
          metadata,
          organizationId: recipient.organizationId,
        }),
      };
    }),
  readAccount: async (userId: SafeId<"user">) =>
    await readNotificationEmailAccount(db, userId),
  unsubscribeLinks: (userId: SafeId<"user">, kind: NotificationKind) =>
    emailUnsubscribeLinks({
      apiBaseUrl,
      frontendUrl,
      token: createEmailUnsubscribeToken({ key, kind, now: now(), userId }),
    }),
  appUrl: (destination: NotificationDestination) => {
    const path = notificationAppPath(destination);
    return path === null ? null : new URL(path, frontendUrl).toString();
  },
  claim: async (recipient, notificationId, refusedClaim) => {
    const at = new Date(now());
    // Under the recipient's row security, like the read before it: a matter
    // lost or a comment deleted since then leaves nothing to claim.
    const claimed = await createRootMembershipScopedDb(
      recipient,
      rlsDatabase,
    )(
      async (tx) =>
        // audit: skip - delivery bookkeeping on the recipient's own notification.
        await tx
          .update(notifications)
          .set({
            // Always later than the claim taken over, whatever the clocks
            // say, so that one can be neither taken over nor given back again.
            emailClaimedAt:
              refusedClaim === undefined
                ? at
                : sql`greatest(${at.toISOString()}::timestamptz, ${refusedClaim}::timestamptz + interval '1 millisecond')`,
          })
          .where(
            and(
              eq(notifications.id, notificationId),
              eq(notifications.userId, recipient.userId),
              eq(notifications.organizationId, recipient.organizationId),
              isNull(notifications.readAt),
              or(
                isNull(notifications.emailClaimedAt),
                refusedClaim === undefined
                  ? undefined
                  : timestampMatchesCasToken(
                      notifications.emailClaimedAt,
                      refusedClaim,
                    ),
              ),
            ),
          )
          .returning({
            claim: timestampCasToken(notifications.emailClaimedAt),
          }),
    );
    return claimed.at(0)?.claim ?? null;
  },
  release: async (notificationId, claim) => {
    // audit: skip - delivery bookkeeping on the recipient's own notification.
    await db
      .update(notifications)
      .set({ emailClaimedAt: null })
      .where(
        and(
          eq(notifications.id, notificationId),
          timestampMatchesCasToken(notifications.emailClaimedAt, claim),
        ),
      );
  },
  sendEmail,
});

/** One job of the queue: rejecting is what makes it back off and try again. */
export const runNotificationEmailJob = async (
  data: NotificationEmailJobData,
  deps: NotificationEmailDeps,
  updateData: (data: NotificationEmailJobData) => Promise<void>,
): Promise<void> => {
  const delivered = await deliverNotificationEmail(data, deps);
  if (Result.isError(delivered)) {
    const { heldClaim } = delivered.error;
    if (heldClaim !== undefined) {
      // The row still says taken: only this job knows that nothing was sent.
      await updateData({ ...data, refusedClaim: heldClaim });
    }
    await Promise.reject(delivered.error);
    return;
  }
  const result = delivered.value;
  const ctx = {
    entityId: data.notificationId,
    queue: NOTIFICATION_EMAIL_QUEUE_NAME,
  };
  if (result.status === "uncertain") {
    observeFailure(result.error, { sink: UNCERTAIN_SINK, ctx });
    return;
  }
  if (result.status === "skipped" && result.reason === "unreadable") {
    observeFailure(
      new NotificationEmailUnreadableError({
        message: "A notification to email points at nothing it can open",
      }),
      { sink: FAILED_SINK, ctx },
    );
  }
};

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
        sendEmail: async (email) => await sendNotificationEmail(email),
      })
    : null;

  const worker = new BullMqWorker<NotificationEmailJobData>(
    NOTIFICATION_EMAIL_QUEUE_NAME,
    async (job) => {
      if (deps !== null) {
        await runNotificationEmailJob(
          job.data,
          deps,
          async (data) => await job.updateData(data),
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
