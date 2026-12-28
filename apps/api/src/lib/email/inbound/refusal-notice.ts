import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { newNotificationRealtimeEvent } from "@stll/api-contract";
import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";

import { member, user } from "@/api/db/auth-schema";
import { stella } from "@/api/db/rls";
import { notifications } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { transactionRole } from "@/api/lib/db/aggregate-lock";
import { correspondenceUserHasAccess } from "@/api/lib/email/correspondence/access";
import type { InboundFiler } from "@/api/lib/email/inbound/acceptance";
import type { OutdatedInboundNotice } from "@/api/lib/email/inbound/drop-log";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import {
  createNotificationsInTransaction,
  type NotificationPing,
  pingNotificationRecipients,
} from "@/api/lib/notifications/notifications";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { broadcastToUser } from "@/api/lib/sse";

type InboundNoticeOptions<TTransaction> = {
  tx: TTransaction;
  /** The receiving worker's own role, which reads any recipient's notice. */
  workerRole: string;
  organizationId: SafeId<"organization">;
  noticeKey: string;
};

type TellInboundRefusalOptions<TTransaction> =
  InboundNoticeOptions<TTransaction> & {
    workspaceId: SafeId<"workspace">;
    dropId: SafeId<"correspondenceDropLog">;
    filer: InboundFiler;
    addressCreatedBy: SafeId<"user"> | null;
    leadUserId: SafeId<"user"> | null;
  };

type WithdrawInboundNoticeOptions<TTransaction> =
  InboundNoticeOptions<TTransaction> & OutdatedInboundNotice;

/**
 * The people told of a matter's unfiled emails. Each call leaves the
 * transaction in another scope than the matter's, so it is its last write.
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
  TellInboundRefusalOptions<Transaction>,
  "filer" | "addressCreatedBy" | "leadUserId"
>) =>
  [
    ...new Set([
      filer.type === "user" ? filer.userId : filer.approvedBy,
      addressCreatedBy,
      leadUserId,
    ]),
  ].filter((candidate) => candidate !== null);

/**
 * The notice under `noticeKey`, whoever has it: people and roles may have
 * changed since it was filed, so it is not looked for among today's. The
 * worker's role sees every row, hence the organization in the condition; its
 * members lead to the index over a person's keys. Leaves the transaction in
 * that role.
 */
const findNotice = async ({
  tx,
  workerRole,
  organizationId,
  noticeKey,
}: InboundNoticeOptions<Transaction>) => {
  await tx.execute(sql`select ${transactionRole(tx, workerRole)}`);
  const found = await tx
    .select({ id: notifications.id, userId: notifications.userId })
    .from(notifications)
    .innerJoin(
      member,
      and(
        eq(member.userId, notifications.userId),
        eq(member.organizationId, notifications.organizationId),
      ),
    )
    .where(
      and(
        eq(notifications.organizationId, organizationId),
        eq(notifications.idempotencyKey, noticeKey),
      ),
    )
    .limit(1);
  return found.at(0) ?? null;
};

/** The sender as stella knows them: a member's name, a mailbox's address. */
const readSenderName = async ({
  tx,
  organizationId,
  filer,
}: Pick<
  TellInboundRefusalOptions<Transaction>,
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
   * A notice somebody has already covers this email too.
   */
  tell: async (options) => {
    if (await findNotice(options)) {
      return;
    }
    await options.tx.execute(
      sql`select ${transactionRole(options.tx, stella.name)}`,
    );
    pingNotificationRecipients(await fileNotice(options));
  },
  /**
   * Takes back the notice of an email that is filed now, or points it at
   * another one it covers.
   */
  withdraw: async (options) => {
    const { tx, organizationId, remainingDropId } = options;
    const notice = await findNotice(options);
    if (!notice) {
      return;
    }
    const isNotice = eq(notifications.id, notice.id);
    // audit: skip - Corrects the recipient's own notification; no member action.
    await (remainingDropId === null
      ? tx.delete(notifications).where(isNotice)
      : tx
          .update(notifications)
          .set({ entityId: remainingDropId })
          .where(isNotice));
    afterCommit(() => {
      broadcastToUser(
        brandPersistedUserId(notice.userId),
        organizationId,
        newNotificationRealtimeEvent(),
      );
    });
  },
};
