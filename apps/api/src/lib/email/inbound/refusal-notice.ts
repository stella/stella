import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { newNotificationRealtimeEvent } from "@stll/api-contract";
import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";

import { member, user } from "@/api/db/auth-schema";
import { SETTING_USER_ID } from "@/api/db/rls";
import { notifications } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { correspondenceUserHasAccess } from "@/api/lib/email/correspondence/access";
import type { InboundFiler } from "@/api/lib/email/inbound/acceptance";
import type { OutdatedInboundNotice } from "@/api/lib/email/inbound/drop-log";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import {
  createNotificationsInTransaction,
  type NotificationPing,
  pingNotificationRecipients,
} from "@/api/lib/notifications/notifications";
import { broadcastToUser } from "@/api/lib/sse";

type InboundNoticeOptions<TTransaction> = {
  tx: TTransaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  filer: InboundFiler;
  addressCreatedBy: SafeId<"user"> | null;
  leadUserId: SafeId<"user"> | null;
};

type TellInboundRefusalOptions<TTransaction> =
  InboundNoticeOptions<TTransaction> & {
    dropId: SafeId<"correspondenceDropLog">;
    noticeKey: string;
  };

type WithdrawInboundNoticeOptions<TTransaction> =
  InboundNoticeOptions<TTransaction> & OutdatedInboundNotice;

/**
 * The people told of a matter's unfiled emails. Each call leaves the
 * transaction in a recipient's scope, so it is its last write.
 */
export type InboundRefusalNotices<TTransaction> = {
  tell: (options: TellInboundRefusalOptions<TTransaction>) => Promise<void>;
  withdraw: (
    options: WithdrawInboundNoticeOptions<TTransaction>,
  ) => Promise<void>;
};

/** Who may be told, in this order: the sender's person comes first. */
const noticeCandidates = ({
  filer,
  addressCreatedBy,
  leadUserId,
}: Pick<
  InboundNoticeOptions<Transaction>,
  "filer" | "addressCreatedBy" | "leadUserId"
>) =>
  [
    ...new Set([
      filer.type === "user" ? filer.userId : filer.approvedBy,
      addressCreatedBy,
      leadUserId,
    ]),
  ].filter((candidate) => candidate !== null);

/** The sender as stella knows them: a member's name, a mailbox's address. */
const readSenderName = async ({
  tx,
  organizationId,
  filer,
}: Pick<
  InboundNoticeOptions<Transaction>,
  "tx" | "organizationId" | "filer"
>) => {
  if (filer.type === "shared_mailbox") {
    return filer.address;
  }
  const rows = await tx
    .select({ name: user.name })
    .from(user)
    .innerJoin(
      member,
      and(
        eq(member.userId, user.id),
        eq(member.organizationId, organizationId),
      ),
    )
    .where(eq(user.id, filer.userId))
    .limit(1);
  return rows.at(0)?.name ?? panic("An accepted sender is a member");
};

const fileNotice = async ({
  tx,
  workspaceId,
  organizationId,
  dropId,
  noticeKey,
  filer,
  ...others
}: TellInboundRefusalOptions<Transaction>): Promise<NotificationPing[]> => {
  for (const userId of noticeCandidates({ filer, ...others })) {
    if (
      !(await correspondenceUserHasAccess({
        tx,
        organizationId,
        workspaceId,
        userId,
      }))
    ) {
      continue;
    }
    return await createNotificationsInTransaction(
      [
        {
          kind: NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED,
          metadata: {
            actorName: await readSenderName({ tx, organizationId, filer }),
          },
          userId,
          organizationId,
          workspaceId,
          entityType: NOTIFICATION_ENTITY_TYPE.CORRESPONDENCE_DROP,
          entityId: dropId,
          idempotencyKey: noticeKey,
        },
      ],
      tx,
    );
  }
  return [];
};

export const inboundRefusalNotices: InboundRefusalNotices<Transaction> = {
  /**
   * Tells one person in stella that an email was not filed, and whose it was:
   * the member who sent it, or whoever approved the shared mailbox it came
   * from. Where that person can no longer open the matter, whoever set up its
   * address is told, then its lead. Only a sender the store has checked gets
   * here. The notice says nothing of the email itself: the matter's list does.
   */
  tell: async (options) => {
    pingNotificationRecipients(await fileNotice(options));
  },
  /**
   * Takes back the notice of an email that is filed now, or points it at
   * another one it covers. The transaction still names the matter it files
   * into, so only the recipient changes: they need no access any more to lose
   * a notice that is wrong.
   */
  withdraw: async ({
    tx,
    organizationId,
    noticeKey,
    remainingDropId,
    ...people
  }: WithdrawInboundNoticeOptions<Transaction>) => {
    for (const userId of noticeCandidates(people)) {
      const isNotice = and(
        eq(notifications.userId, userId),
        eq(notifications.organizationId, organizationId),
        eq(notifications.idempotencyKey, noticeKey),
      );
      // db-await-in-loop: at most three people, each in their own scope
      await tx.execute(
        sql`select set_config(${SETTING_USER_ID}, ${userId}, true)`,
      );
      // audit: skip - Corrects the recipient's own notification; no member action.
      const changed =
        remainingDropId === null
          ? // db-await-in-loop: at most three people, each in their own scope
            await tx
              .delete(notifications)
              .where(isNotice)
              .returning({ id: notifications.id })
          : // db-await-in-loop: at most three people, each in their own scope
            await tx
              .update(notifications)
              .set({ entityId: remainingDropId })
              .where(isNotice)
              .returning({ id: notifications.id });
      if (changed.length > 0) {
        afterCommit(() => {
          broadcastToUser(
            userId,
            organizationId,
            newNotificationRealtimeEvent(),
          );
        });
        return;
      }
    }
  },
};
