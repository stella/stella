import { and, asc, eq } from "drizzle-orm";

import type { CorrespondenceDropReason } from "@stll/api-contract/correspondence";
import { Temporal } from "@stll/time";

import { correspondenceDropLogs } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { InboundFiler } from "@/api/lib/email/inbound/acceptance";
import type { InboundTransaction } from "@/api/lib/email/inbound/sender";
import type { SanitizedFileName } from "@/api/lib/sanitize-filename";

type InboundMatter = {
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
};

type InboundNoticeKeyOptions = {
  workspaceId: SafeId<"workspace">;
  filer: InboundFiler;
  receivedAt: string;
};

/** One notice covers a sender's refused emails to a matter within an hour. */
export const inboundNoticeKey = ({
  workspaceId,
  filer,
  receivedAt,
}: InboundNoticeKeyOptions) => {
  const senderId = filer.type === "user" ? filer.userId : filer.allowedSenderId;
  const hour = Temporal.Instant.from(receivedAt).round({
    smallestUnit: "hour",
    roundingMode: "floor",
  });
  return `inbound-email-refused:${workspaceId}:${senderId}:${hour.toString()}`;
};

type RecordInboundDropOptions = InboundMatter & {
  tx: InboundTransaction;
  dropId: SafeId<"correspondenceDropLog">;
  sender: string | null;
  receivedAt: string;
  reason: CorrespondenceDropReason;
  attachmentName: SanitizedFileName | null;
  /** The notice that covers it; null where nobody may be told. */
  noticeKey: string | null;
};

/**
 * Lists an unfiled email once. A redelivery changes the entry only while it
 * says that a check gave no answer. The caller holds the matter's row lock.
 *
 * `isUntold` says whether its sender is still to be told: a refusal already
 * settled, or told of before, is not told again to somebody whose access or
 * role changed since.
 */
export const recordInboundDrop = async ({
  tx,
  dropId,
  workspaceId,
  organizationId,
  sender,
  receivedAt,
  reason,
  attachmentName,
  noticeKey,
}: RecordInboundDropOptions): Promise<{ isUntold: boolean }> => {
  // audit: skip - Mail intake bookkeeping; the entry is itself the record of the refusal.
  const recorded = await tx
    .insert(correspondenceDropLogs)
    .values({
      id: dropId,
      workspaceId,
      organizationId,
      senderAddress: sender ?? "",
      reason,
      attachmentName,
      noticeKey,
      receivedAt: new Date(receivedAt),
    })
    .onConflictDoNothing({ target: correspondenceDropLogs.id })
    .returning({ id: correspondenceDropLogs.id });
  if (recorded.length > 0) {
    return { isUntold: noticeKey !== null };
  }
  const isOpen = and(
    eq(correspondenceDropLogs.id, dropId),
    eq(correspondenceDropLogs.workspaceId, workspaceId),
    eq(correspondenceDropLogs.reason, "check_unavailable"),
  );
  const open = await tx
    .select({ noticeKey: correspondenceDropLogs.noticeKey })
    .from(correspondenceDropLogs)
    .where(isOpen)
    .limit(1);
  const entry = open.at(0);
  if (!entry) {
    return { isUntold: false };
  }
  // audit: skip - Mail intake bookkeeping; the entry is itself the record of the refusal.
  await tx
    .update(correspondenceDropLogs)
    .set({ reason, attachmentName, noticeKey: entry.noticeKey ?? noticeKey })
    .where(isOpen);
  return { isUntold: entry.noticeKey === null && noticeKey !== null };
};

type CloseInboundDropOptions = InboundMatter & {
  tx: InboundTransaction;
  dropId: SafeId<"correspondenceDropLog">;
};

/** A notice whose email was filed after all, and what it still covers. */
export type OutdatedInboundNotice = {
  noticeKey: string;
  /** Another unfiled email of the same notice; null if none is left. */
  remainingDropId: SafeId<"correspondenceDropLog"> | null;
};

/** Removes the entry of an email that is filed now. */
export const closeInboundDrop = async ({
  tx,
  dropId,
  workspaceId,
  organizationId,
}: CloseInboundDropOptions): Promise<OutdatedInboundNotice | null> => {
  // audit: skip - Mail intake bookkeeping; the filing that closes the entry is the event.
  const closed = await tx
    .delete(correspondenceDropLogs)
    .where(
      and(
        eq(correspondenceDropLogs.id, dropId),
        eq(correspondenceDropLogs.workspaceId, workspaceId),
        eq(correspondenceDropLogs.organizationId, organizationId),
      ),
    )
    .returning({ noticeKey: correspondenceDropLogs.noticeKey });
  const noticeKey = closed.at(0)?.noticeKey ?? null;
  if (noticeKey === null) {
    return null;
  }
  const remaining = await tx
    .select({ id: correspondenceDropLogs.id })
    .from(correspondenceDropLogs)
    .where(
      and(
        eq(correspondenceDropLogs.workspaceId, workspaceId),
        eq(correspondenceDropLogs.organizationId, organizationId),
        eq(correspondenceDropLogs.noticeKey, noticeKey),
      ),
    )
    .orderBy(
      asc(correspondenceDropLogs.receivedAt),
      asc(correspondenceDropLogs.id),
    )
    .limit(1);
  return { noticeKey, remainingDropId: remaining.at(0)?.id ?? null };
};
