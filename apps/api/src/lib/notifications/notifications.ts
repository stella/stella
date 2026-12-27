import { panic } from "better-result";
import { and, eq, inArray, ne } from "drizzle-orm";

import { newNotificationRealtimeEvent } from "@stll/api-contract";
import {
  NOTIFICATION_CHANNEL,
  NOTIFICATION_CHANNELS,
} from "@stll/api-contract/notification-preferences";
import type { NotificationChannel } from "@stll/api-contract/notification-preferences";
import type {
  DocumentCommentRef,
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
  NotificationEntityType,
  NotificationKind,
  NotificationMetadataByKind,
} from "@stll/api-contract/notifications";
import { pushEach } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { isNotificationEmailKind } from "@stll/transactional/emails/notification";

import { member as organizationMember, user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import { notifications, workspaceMembers } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readNotificationOverrides } from "@/api/lib/db/account-row";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { scheduleNotificationEmails } from "@/api/lib/email/notification-email-queue";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { LIMITS } from "@/api/lib/limits";
import { withoutMuted } from "@/api/lib/notifications/notification-mutes";
import { notificationChannelEnabled } from "@/api/lib/notifications/notification-preferences";
import type { NotificationOverrides } from "@/api/lib/notifications/notification-preferences";
import { schedulePushDeliveries } from "@/api/lib/push/push-delivery-queue";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { broadcastToUser } from "@/api/lib/sse";

/**
 * Compile-time totality gate: a kind added without an entity-pointer decision
 * fails this constraint rather than defaulting to "points at nothing".
 */
type TotalEntityRefMap<
  T extends Record<
    NotificationKind,
    {
      entityType: NotificationEntityType | null;
      entityId: string | null;
      workspaceId: SafeId<"workspace"> | null;
      commentId?: SafeId<"comment"> | null;
    }
  >,
> = T;

type ChatRef = {
  entityType: typeof NOTIFICATION_ENTITY_TYPE.CHAT_THREAD;
  entityId: SafeId<"chatThread">;
  /** The chat's matter; null for one outside any. */
  workspaceId: SafeId<"workspace"> | null;
};

/** A comment in a chat: the chat, opened at the comment. */
type ChatCommentRef = ChatRef & { commentId: SafeId<"comment"> };

/** An item of the Inbox, which opens there. */
type SignalRef = {
  entityType: typeof NOTIFICATION_ENTITY_TYPE.SIGNAL;
  entityId: SafeId<"signal">;
  /** The item's matter; null for one outside any. */
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * What each kind points at. The pointer is derived from the kind, not chosen
 * per call, so a producer cannot file a flow-run notification against a report
 * export id.
 *
 * `workspaceId` travels with the pointer because every target route is
 * `/workspaces/:workspaceId/...`: an entity id alone is not addressable. It is
 * the matter the producer already validated, never a value off a request body.
 *
 * A kind that tells of a comment names it in `commentId`: the notification is
 * deleted with the comment. Null for a comment kept outside `comments`; one
 * written in a document's file is named by `documentComment` instead.
 */
type NotificationEntityRefByKind = TotalEntityRefMap<{
  // A comment on a list item points at the item, one on a document at the
  // document, one on a task at the task, one in a chat at the chat; each opens
  // on its own surface.
  [NOTIFICATION_KIND.MENTION]:
    | ({
        entityId: SafeId<"entity">;
        workspaceId: SafeId<"workspace">;
      } & (
        | {
            entityType: typeof NOTIFICATION_ENTITY_TYPE.DOCUMENT;
            documentComment: DocumentCommentRef;
          }
        | {
            entityType:
              | typeof NOTIFICATION_ENTITY_TYPE.ENTITY
              | typeof NOTIFICATION_ENTITY_TYPE.TASK;
            commentId: SafeId<"comment"> | null;
          }
      ))
    | ChatCommentRef;
  [NOTIFICATION_KIND.COMMENT]: {
    entityType: "task";
    entityId: SafeId<"entity">;
    workspaceId: SafeId<"workspace">;
    commentId: SafeId<"comment">;
  };
  [NOTIFICATION_KIND.CHAT_COMMENT]: ChatCommentRef;
  [NOTIFICATION_KIND.CHAT_SHARED]: ChatRef;
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: SignalRef;
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: SignalRef;
  [NOTIFICATION_KIND.REQUEST_DECLINED]: SignalRef;
  [NOTIFICATION_KIND.REQUEST_REOPENED]: SignalRef;
  [NOTIFICATION_KIND.TASK_ASSIGNED]: {
    entityType: "task";
    entityId: SafeId<"entity">;
    workspaceId: SafeId<"workspace">;
  };
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: {
    entityType: "report_export";
    entityId: SafeId<"reportExport">;
    workspaceId: SafeId<"workspace">;
  };
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: {
    entityType: "report_export";
    entityId: SafeId<"reportExport">;
    workspaceId: SafeId<"workspace">;
  };
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: {
    entityType: "flow_run";
    entityId: SafeId<"flowRun">;
    workspaceId: SafeId<"workspace">;
  };
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: {
    entityType: "flow_run";
    entityId: SafeId<"flowRun">;
    workspaceId: SafeId<"workspace">;
  };
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]: {
    entityType: "flow_run";
    entityId: SafeId<"flowRun">;
    workspaceId: SafeId<"workspace">;
  };
  // The chat the member asked to hear about; a chat outside a matter has no
  // workspace, and the link opens it from the chat list.
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: ChatRef;
  [NOTIFICATION_KIND.ANNOUNCEMENT]: {
    entityType: null;
    entityId: null;
    workspaceId: null;
  };
}>;

/**
 * One notification to file. The kind fixes both the metadata shape (exactly
 * the ICU parameters its message renders) and the entity pointer, so a call
 * site that sends the wrong parameters or the wrong pointer does not compile.
 *
 * `idempotencyKey` is scoped per user and must be derived from the event, not
 * from the moment: a redelivered job re-running this with the same key is a
 * no-op instead of a second badge.
 */
export type NewNotification = {
  [K in NotificationKind]: {
    kind: K;
    metadata: NotificationMetadataByKind[K];
    userId: SafeId<"user">;
    organizationId: SafeId<"organization">;
    idempotencyKey: string;
  } & NotificationEntityRefByKind[K];
}[NotificationKind];

/**
 * Rows per INSERT when fanning out to many recipients. Bounded so one
 * announcement to a large firm cannot build a single statement with thousands
 * of parameter placeholders.
 */
export const NOTIFICATION_INSERT_BATCH_SIZE = 200;

/**
 * Structural handle the cross-user fan-out writes through. Declared
 * structurally rather than as `typeof rootDb` so the fan-out can be exercised
 * against the embedded test database; request paths reach it only through
 * {@link fanOutCrossUserNotifications}.
 */
export type NotificationFanOutDb = {
  transaction: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>;
};

/**
 * One recipient stream owed what this write filed for it: a content-free
 * "your notifications changed" ping when a row reached their inbox, and the
 * rows owed a push alert or an email.
 *
 * Handed back rather than sent from inside the write so the ping cannot
 * outrun the row it announces: a client answers each event with exactly one
 * re-read, so a ping delivered before its transaction commits buys the reader
 * a stale badge until something unrelated refetches. The ids are what the
 * recipient's devices and mailbox are sent, once the same commit has happened.
 */
export type NotificationPing = {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  /** Whether a row this write inserted shows in their inbox. */
  inbox: boolean;
  /**
   * Rows this write inserted whose kind the recipient takes by push; a
   * replayed idempotency key adds none.
   */
  pushNotificationIds: SafeId<"notification">[];
  /** Rows this write inserted whose kind the recipient takes by email. */
  emailNotificationIds: SafeId<"notification">[];
};

type NotificationInsertRow = {
  id: SafeId<"notification">;
  kind: NotificationKind;
  userId: string;
  organizationId: SafeId<"organization">;
  inInbox: boolean;
};

/**
 * The channels a notification row is delivered on: those its recipient takes
 * its kind on, less email for a report export, which sends its own status
 * email from the export's claim rather than from the row.
 */
const deliveredChannels = (
  overrides: NotificationOverrides,
  kind: NotificationKind,
): NotificationChannel[] =>
  NOTIFICATION_CHANNELS.filter(
    (channel) =>
      notificationChannelEnabled(overrides, kind, channel) &&
      (channel !== NOTIFICATION_CHANNEL.EMAIL || isNotificationEmailKind(kind)),
  );

/**
 * Files `rows`, each on the channels its recipient takes its kind on
 * (`notificationChannelEnabled`). A row goes to the inbox only when they take
 * the kind in the app; it is still written when they take it only by push or
 * email, since those deliveries read it, and not at all when they take it on
 * no channel or silenced what it is about.
 */
const insertNotifications = async (
  rows: readonly NewNotification[],
  writeBatch: (
    insert: (tx: Transaction) => Promise<NotificationInsertRow[]>,
  ) => Promise<NotificationInsertRow[]>,
): Promise<NotificationPing[]> => {
  if (rows.length === 0) {
    return [];
  }

  const preferences = new Map<string, NotificationOverrides>();
  const inserted: NotificationInsertRow[] = [];
  for (const batch of chunkItems(rows, NOTIFICATION_INSERT_BATCH_SIZE)) {
    const batchRows = await writeBatch(async (tx) => {
      // Read in the filing transaction, so a preference or a mute changed
      // after it committed applies to the next notification, never half of
      // this one.
      const overrides = await readNotificationOverrides(
        tx,
        batch.map((row) => row.userId),
      );
      const wanted = await withoutMuted(tx, batch);
      for (const [userId, userOverrides] of overrides) {
        preferences.set(userId, userOverrides);
      }
      const values = wanted.flatMap((row) => {
        const channels = deliveredChannels(
          overrides.get(row.userId) ?? {},
          row.kind,
        );
        if (channels.length === 0) {
          return [];
        }
        return [
          {
            id: createSafeId<"notification">(),
            userId: row.userId,
            organizationId: row.organizationId,
            kind: row.kind,
            metadata: row.metadata,
            entityType: row.entityType,
            entityId: row.entityId,
            documentComment:
              "documentComment" in row ? row.documentComment : null,
            workspaceId: row.workspaceId,
            commentId: "commentId" in row ? row.commentId : null,
            idempotencyKey: row.idempotencyKey,
            inInbox: channels.includes(NOTIFICATION_CHANNEL.IN_APP),
          },
        ];
      });
      if (values.length === 0) {
        return [];
      }
      return await tx
        .insert(notifications)
        .values(values)
        .onConflictDoNothing()
        .returning({
          id: notifications.id,
          kind: notifications.kind,
          userId: notifications.userId,
          organizationId: notifications.organizationId,
          inInbox: notifications.inInbox,
        });
    });
    pushEach(inserted, batchRows);
  }

  // One ping per recipient stream. Collapsed per (user, organization) so an
  // announcement does not emit a burst to the same tab; each stream keeps the
  // ids it was filed.
  const pings = new Map<string, NotificationPing>();
  for (const row of inserted) {
    const key = `${row.userId}:${row.organizationId}`;
    const ping =
      pings.get(key) ??
      ({
        userId: brandPersistedUserId(row.userId),
        organizationId: row.organizationId,
        inbox: false,
        pushNotificationIds: [],
        emailNotificationIds: [],
      } satisfies NotificationPing);
    pings.set(key, ping);
    const channels = deliveredChannels(
      preferences.get(row.userId) ?? {},
      row.kind,
    );
    ping.inbox ||= row.inInbox;
    if (channels.includes(NOTIFICATION_CHANNEL.PUSH)) {
      ping.pushNotificationIds.push(row.id);
    }
    if (channels.includes(NOTIFICATION_CHANNEL.EMAIL)) {
      ping.emailNotificationIds.push(row.id);
    }
  }
  return [...pings.values()];
};

/**
 * File notifications a recipient is writing for THEMSELVES, in the caller's
 * own transaction: the user-and-organization RLS scope already admits those
 * rows, so they land atomically with whatever write caused them instead of in
 * a second round trip that a crash could lose.
 *
 * Returns the pings the caller must send with {@link pingNotificationRecipients}
 * AFTER that transaction commits. Nothing is broadcast here, because when this
 * returns the rows are still invisible to everybody, the recipient included.
 *
 * Rejections propagate: filing the notification is part of the caller's write,
 * so it fails or rolls back with it.
 */
export const createNotificationsInTransaction = async (
  rows: readonly NewNotification[],
  tx: Transaction,
): Promise<NotificationPing[]> =>
  await insertNotifications(rows, async (insert) => await insert(tx));

/**
 * File notifications addressed to OTHER people (a mentioned colleague, every
 * member of a firm) through `database`, and ping them.
 *
 * No caller's RLS scope can admit a row addressed to somebody else, so the
 * handle is one that can write for any recipient; the recipient and
 * organization each row names are always server-derived. Its own transaction
 * has committed by the time this returns, so the pings go out here and no
 * caller has to remember them.
 *
 * Rejections propagate — the caller decides whether to fail the request or
 * hand it to `detached`, which captures. Nothing is swallowed here.
 */
export const fanOutNotifications = async (
  rows: readonly NewNotification[],
  database: NotificationFanOutDb,
  pingRecipients: (
    pings: readonly NotificationPing[],
  ) => void = pingNotificationRecipients,
): Promise<void> => {
  // Each batch commits alone, and a retry returns only the rows it adds. So
  // each batch is pinged before the next is filed: were a later one to fail,
  // nobody already filed would be left without their alert.
  for (const batch of chunkItems(rows, NOTIFICATION_INSERT_BATCH_SIZE)) {
    pingRecipients(
      await insertNotifications(
        batch,
        async (insert) => await database.transaction(insert),
      ),
    );
  }
};

/**
 * {@link fanOutNotifications} for request handlers: files rows addressed to
 * other people through the owner connection, the one handle that admits them.
 */
export const fanOutCrossUserNotifications = async (
  rows: readonly NewNotification[],
): Promise<void> => {
  await fanOutNotifications(rows, rootDb);
};

/**
 * Send the content-free pings {@link createNotificationsInTransaction} handed
 * back, once the transaction they belong to has committed. The event carries
 * no payload, so a recipient's client answers it by re-reading the ordinary
 * authorized endpoint.
 *
 * The same moment queues an alert to each recipient's registered mobile
 * devices and an email for the kinds that email, one per notification.
 * Queueing is detached and captured: a failure there never reaches the write
 * that filed the notification.
 */
export const pingNotificationRecipients = (
  pings: readonly NotificationPing[],
  schedulePush: (
    notificationIds: readonly SafeId<"notification">[],
  ) => void = schedulePushDeliveries,
  scheduleEmail: (
    notificationIds: readonly SafeId<"notification">[],
  ) => void = scheduleNotificationEmails,
): void => {
  // Called inside the filing transaction, the pings still wait for it.
  afterCommit(() => {
    for (const { inbox, organizationId, userId } of pings) {
      if (inbox) {
        broadcastToUser(userId, organizationId, newNotificationRealtimeEvent());
      }
    }
    schedulePush(
      pings.flatMap(({ pushNotificationIds }) => pushNotificationIds),
    );
    scheduleEmail(
      pings.flatMap(({ emailNotificationIds }) => emailNotificationIds),
    );
  });
};

/**
 * `@someone@example.com` in free text. Email is the only handle the product
 * exposes today, so mention syntax is an email preceded by `@`.
 */
const MENTION_PATTERN =
  /@(?<email>[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gu;

export type MentionTargets = {
  actorName: string;
  userIds: SafeId<"user">[];
};

/**
 * Resolve `@email` mentions in `text` to users who are members of
 * `workspaceId` and of its organization.
 *
 * `workspaceId` must be server-derived (the handler's validated workspace),
 * never read off the body: it is the whole containment. An address that is not
 * a member of that workspace resolves to nobody, so a comment cannot be used
 * to probe for accounts or to notify somebody who cannot see the thread.
 */
export const resolveMentionTargets = async (
  tx: Transaction,
  {
    actorUserId,
    organizationId,
    text,
    workspaceId,
  }: {
    actorUserId: SafeId<"user">;
    organizationId: SafeId<"organization">;
    text: string;
    workspaceId: SafeId<"workspace">;
  },
): Promise<MentionTargets> => {
  const mentioned = [
    ...new Set(
      [...text.matchAll(MENTION_PATTERN)].flatMap((match) => {
        const email = match.groups?.["email"];
        return email ? [email] : [];
      }),
    ),
  ].slice(0, LIMITS.mentionTargetsMax);
  if (mentioned.length === 0) {
    // Nothing to name, so nothing to look the actor's name up for.
    return { actorName: "", userIds: [] };
  }

  // The actor is the authenticated caller, a member of the organization they
  // act in, so a miss here is a broken invariant, not an absent name.
  const actorRow = await tx
    .select({ name: user.name })
    .from(user)
    .innerJoin(
      organizationMember,
      and(
        eq(organizationMember.userId, user.id),
        eq(organizationMember.organizationId, organizationId),
      ),
    )
    .where(eq(user.id, actorUserId))
    .limit(1);
  const actorName =
    actorRow.at(0)?.name ?? panic("the mentioning user's own row is missing");

  // Stored addresses are whatever the identity provider recorded, and a
  // reader types the address they see. Match both the verbatim mention and its
  // normalized form rather than folding the column, which would turn the
  // unique email index into a sequential scan of every account.
  const candidates = [
    ...new Set(mentioned.flatMap((email) => [email, normalizeEmail(email)])),
  ];

  const members = await tx
    .select({ userId: user.id })
    .from(user)
    .innerJoin(workspaceMembers, eq(workspaceMembers.userId, user.id))
    .innerJoin(
      organizationMember,
      and(
        eq(organizationMember.userId, user.id),
        eq(organizationMember.organizationId, organizationId),
      ),
    )
    .where(
      and(
        inArray(user.email, candidates),
        ne(user.id, actorUserId),
        eq(workspaceMembers.workspaceId, workspaceId),
      ),
    )
    .limit(LIMITS.mentionTargetsMax);

  return {
    actorName,
    userIds: members.map((member) => brandPersistedUserId(member.userId)),
  };
};

/**
 * An announcement's audience: every current member of the organization, read
 * in the caller's scoped transaction. The member policy admits every member of
 * the caller's active organization, whether or not they share a matter with
 * the caller. Callers pass their cap plus one so an oversized audience is
 * detected and refused rather than silently truncated.
 */
export const listAnnouncementRecipients = async (
  tx: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
  limit: number,
): Promise<{ userId: string }[]> =>
  await tx
    .select({ userId: organizationMember.userId })
    .from(organizationMember)
    .where(eq(organizationMember.organizationId, organizationId))
    .limit(limit);
