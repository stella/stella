import { panic, Result } from "better-result";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { QUEUED_MESSAGE_FILES_ON_REMOVE } from "@stll/api-contract/chat-queue";

import type { Transaction } from "@/api/db/root";
import { defaultDatabaseRetry } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatQueuedMessages } from "@/api/db/schema";
import { isChatAttachmentPart } from "@/api/handlers/chat/chat-message-parts";
import {
  lockQueueThreadOnTx,
  parseQueuedChatSend,
} from "@/api/handlers/chat/queue/chat-queue-store";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  type EndedQueuedMessage,
  withdrawQueuedChatMessageOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { shareLegalHoldFences } from "@/api/lib/workspaces/legal-holds/holds";

/**
 * A queued message handed to a running turn as a steer. The steer marks the
 * revision it handed over; the run's report on that steer decides the rest
 * under the thread lock: taken, the message ends at that revision (an edit
 * since keeps it queued; what a legal hold retains is kept apart), as the
 * answer it joined stores its words in a transaction of its own; refused, the
 * mark is cleared and the message waits for the turn's end like any other. The
 * turn's producer reads the run's reports before the run's end, and the queue
 * sends nothing before the turn ended, so a taken message is gone before the
 * queue could send it. The member hands it over on purpose: it joins the running turn at
 * that turn's own level, not at the one the message was queued with. Taking
 * the message back afterwards does not take it from the turn.
 */

/**
 * A steer's `inputId` as the id of the queued message it may name. Every
 * steer input id is validated as a UUID where it enters (the steer request,
 * the run's report), so one that is not is a defect.
 */
export const steeredMessageIdOf = (inputId: string): SafeId<"chatMessage"> => {
  const parsed = v.safeParse(resourceIdSchema("chatMessage"), inputId);
  return parsed.success
    ? parsed.output
    : panic("A steer input id is not a message id");
};

type SteeredMessageOnTx = {
  id: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
};

/** Writes only the mark: the message's `updatedAt` tells of edits alone. */
const steerMark = (revision: number | null) =>
  replayWrite(chatQueuedMessages, {
    steeredRevision: revision,
    updatedAt: sql`${chatQueuedMessages.updatedAt}`,
  });

/**
 * Mark queued message `id` as handed to a turn at `revision`; `changed`
 * when it is no longer queued at that revision (edited, sent or removed
 * since), or a steer of another revision is still open: the runner takes one
 * input per id, so a second revision would be removed for the first one's
 * report. `not-raw` when that revision is queued to be sent anonymized: a
 * steer hands the computer the text as it is, and a turn on a computer is
 * never anonymized, so it goes as a message of its own. `has-files` when it
 * carries files: a steer hands over text alone, and the message would leave
 * the queue without them. The caller holds the thread lock.
 */
export const markSteeredQueuedMessageOnTx = async ({
  id,
  revision,
  threadId,
  tx,
}: SteeredMessageOnTx & { revision: number }): Promise<
  "marked" | "changed" | "not-raw" | "has-files"
> => {
  const at = and(
    eq(chatQueuedMessages.id, id),
    eq(chatQueuedMessages.threadId, threadId),
    eq(chatQueuedMessages.revision, revision),
  );
  const queued = (
    await tx
      .select({ request: chatQueuedMessages.request })
      .from(chatQueuedMessages)
      .where(at)
      .limit(1)
  ).at(0);
  if (queued === undefined) {
    return "changed";
  }
  const send = parseQueuedChatSend(queued.request);
  if (send.sendMode !== CHAT_SEND_MODE.rawOverride) {
    return "not-raw";
  }
  if (send.message.parts.some(isChatAttachmentPart)) {
    return "has-files";
  }
  const mark = steerMark(revision);
  // A repeat of the same steer marks the same revision again.
  // audit: skip — the mark is bookkeeping of a steer; the message leaves the queue audited once the run took it
  const marked = await tx
    .update(chatQueuedMessages)
    .set(mark.set)
    .where(
      and(
        at,
        or(
          isNull(chatQueuedMessages.steeredRevision),
          eq(chatQueuedMessages.steeredRevision, revision),
        ),
      ),
    )
    .returning({ id: chatQueuedMessages.id });
  return marked.length > 0 ? "marked" : "changed";
};

/** Clear the steer mark of `id`: the steer was refused. The caller holds the thread lock. */
export const clearSteeredQueuedMessageOnTx = async ({
  id,
  threadId,
  tx,
}: SteeredMessageOnTx): Promise<void> => {
  const clear = steerMark(null);
  // audit: skip — clearing a steer mark changes no stored content
  await tx
    .update(chatQueuedMessages)
    .set(clear.set)
    .where(
      and(
        eq(chatQueuedMessages.id, id),
        eq(chatQueuedMessages.threadId, threadId),
        clear.setWhere,
      ),
    );
};

/**
 * End queued message `id` because the run took it as a steer, at the revision
 * the steer handed over; undefined when no steer of it is open or it was
 * edited since (the edit is the member's newer word, sent at the turn's end).
 * The caller holds the organization's hold fence and then the thread lock, and
 * audits what ended.
 */
const takeSteeredQueuedMessageOnTx = async ({
  id,
  organizationId,
  threadId,
  tx,
}: SteeredMessageOnTx & { organizationId: SafeId<"organization"> }): Promise<
  EndedQueuedMessage | undefined
> => {
  const steered = (
    await tx
      .select({ revision: chatQueuedMessages.steeredRevision })
      .from(chatQueuedMessages)
      .where(
        and(
          eq(chatQueuedMessages.id, id),
          eq(chatQueuedMessages.threadId, threadId),
          isNotNull(chatQueuedMessages.steeredRevision),
        ),
      )
      .limit(1)
  ).at(0);
  const revision = steered?.revision ?? null;
  if (revision === null) {
    return undefined;
  }
  const taken = await withdrawQueuedChatMessageOnTx({
    filesOnRemove: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
    id,
    organizationId,
    revision,
    threadId,
    tx,
  });
  if (taken.type === "withdrawn") {
    return taken.message;
  }
  await clearSteeredQueuedMessageOnTx({ id, threadId, tx });
  return undefined;
};

/** What a run said of a steer: the harness took it, or it did not. */
export type QueuedSteerReport = "taken" | "refused";

/**
 * The settlement waits for a hold being placed or released, no longer than the
 * connection lets a statement wait. One cut short changed nothing and is
 * written again; one whose answer was lost finds no mark and changes nothing.
 */
const SETTLE_RETRY = {
  retry: {
    times: 3,
    delayMs: 100,
    backoff: "exponential",
    shouldRetry: (error: SafeDbError) =>
      defaultDatabaseRetry.retry?.shouldRetry?.(error) === true ||
      isPgError(error, PG_ERROR.QUERY_CANCELED) ||
      isPgError(error, PG_ERROR.LOCK_NOT_AVAILABLE),
  },
} as const;

type SteeredQueueOwner = {
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

/**
 * What a turn's producer does with a run's report on steer `inputId`. A
 * steer that named no queued message (one written in the composer) finds no
 * mark and changes nothing.
 */
export const createSteeredQueue = ({
  organizationId,
  recordAuditEvent,
  safeDb,
  threadId,
  userId,
}: SteeredQueueOwner) => ({
  settle: async (
    inputId: string,
    report: QueuedSteerReport,
  ): Promise<Result<void, SafeDbError>> => {
    const id = steeredMessageIdOf(inputId);
    const settled = await safeDb(async (tx) => {
      if (report === "taken") {
        // What a legal hold keeps is read under the organization's fence,
        // which goes before the thread's row. The turn holds no lock while
        // its producer reads reports, so this waits for a hold being placed
        // or released, never for the turn itself.
        await shareLegalHoldFences({ tx, organizationIds: [organizationId] });
      }
      const thread = await lockQueueThreadOnTx({
        organizationId,
        threadId,
        tx,
        userId,
      });
      if (thread === undefined) {
        return "kept";
      }
      if (report === "refused") {
        await clearSteeredQueuedMessageOnTx({ id, threadId, tx });
        return "kept";
      }
      const taken = await takeSteeredQueuedMessageOnTx({
        id,
        organizationId,
        threadId,
        tx,
      });
      if (taken === undefined) {
        return "kept";
      }
      const metadata = { threadId, queued: true, steered: true };
      await recordAuditEvent(tx, {
        action:
          taken.outcome === "deleted"
            ? AUDIT_ACTION.DELETE
            : AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
        resourceId: id,
        workspaceId: thread.workspaceId,
        metadata:
          taken.outcome === "deleted"
            ? metadata
            : { ...metadata, change: "queued-message-ended" },
      });
      return "taken";
    }, SETTLE_RETRY);
    if (Result.isError(settled)) {
      return Result.err(settled.error);
    }
    if (settled.value === "taken") {
      await announceChatQueueChange({
        organizationId,
        roles: QUEUE_READING_ROLES,
        threadIds: [threadId],
        userId,
      });
    }
    return Result.ok(undefined);
  },
});
