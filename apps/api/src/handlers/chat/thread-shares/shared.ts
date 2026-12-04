import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import {
  CHAT_THREAD_PARTICIPANT_ROLES,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
  type ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";

import { abortTransaction } from "@/api/db/safe-db";
import { chatThreads, chatThreadShares } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  chatThreadAccessColumns,
  ownerOnlyChatThreadError,
  readableChatThreadPredicate,
} from "@/api/handlers/chat/thread-shares/access";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, userIdSchema } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const threadParams = v.object({
  threadId: resourceIdSchema("chatThread"),
});

// User ids are auth-provider ids, not UUIDs.
export const participantParams = v.object({
  threadId: resourceIdSchema("chatThread"),
  userId: userIdSchema,
});

export const participantRoleSchema = v.picklist(CHAT_THREAD_PARTICIPANT_ROLES);

/** What happened to a share, as its audit entry records it. */
export const CHAT_THREAD_SHARE_EVENT = {
  shared: "shared",
  removed: "removed",
  left: "left",
} as const;

type ChatThreadShareEvent =
  (typeof CHAT_THREAD_SHARE_EVENT)[keyof typeof CHAT_THREAD_SHARE_EVENT];

type OwnedThread = {
  workspaceId: SafeId<"workspace"> | null;
  dataWorkspaceIds: SafeId<"workspace">[];
  /** Matters the owner pinned; a reader through a share must reach them. */
  contextMatterIds: SafeId<"workspace">[];
};

type ThreadOwnerScope = {
  tx: Transaction;
  threadId: SafeId<"chatThread">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const chatThreadNotFoundError = () =>
  new HandlerError({
    status: 404,
    code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
    message: "Chat thread not found",
  });

/**
 * The caller's own thread. A thread the caller only reads through a share
 * aborts as owner-only, so the refusal says the operation is the owner's; one
 * they cannot read at all aborts as not found. Throws, so the transaction
 * that asked commits nothing (run it through `abortableTx`).
 */
export const readOwnedThreadOnTx = async ({
  tx,
  threadId,
  organizationId,
  userId,
}: ThreadOwnerScope): Promise<OwnedThread> => {
  const reader = { organizationId, userId };
  const thread = (
    await tx
      .select({
        workspaceId: chatThreads.workspaceId,
        dataWorkspaceIds: chatThreads.dataWorkspaceIds,
        contextMatterIds: chatThreads.contextMatterIds,
        ...chatThreadAccessColumns(reader),
      })
      .from(chatThreads)
      .where(
        and(eq(chatThreads.id, threadId), readableChatThreadPredicate(reader)),
      )
      .limit(1)
  ).at(0);
  if (thread === undefined) {
    abortTransaction(chatThreadNotFoundError());
  }
  if (thread.ownerUserId !== userId) {
    abortTransaction(ownerOnlyChatThreadError());
  }
  return {
    workspaceId: thread.workspaceId,
    dataWorkspaceIds: thread.dataWorkspaceIds,
    contextMatterIds: thread.contextMatterIds,
  };
};

/** {@link readOwnedThreadOnTx}, fenced for a change to the thread's shares. */
export const lockOwnedThreadOnTx = async (
  scope: ThreadOwnerScope,
): Promise<OwnedThread> => {
  await withAggregateLock({
    tx: scope.tx,
    aggregate: "chatThread",
    id: {
      id: scope.threadId,
      organizationId: scope.organizationId,
      userId: scope.userId,
    },
    mode: "update",
  });
  return await readOwnedThreadOnTx(scope);
};

export const notParticipantError = () =>
  new HandlerError({
    status: 404,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.notParticipant,
    message: "This chat is not shared with this person.",
  });

/** A member share of the thread naming `userId`, in the enclosing statement. */
export const memberShareOf = ({
  threadId,
  organizationId,
  userId,
}: {
  threadId: SafeId<"chatThread">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) =>
  and(
    eq(chatThreadShares.threadId, threadId),
    eq(chatThreadShares.organizationId, organizationId),
    eq(chatThreadShares.targetKind, CHAT_THREAD_SHARE_TARGET.member),
    eq(chatThreadShares.userId, userId),
  );

/** The matter share of the thread, in the enclosing statement. */
export const matterShareOf = ({
  threadId,
  organizationId,
}: {
  threadId: SafeId<"chatThread">;
  organizationId: SafeId<"organization">;
}) =>
  and(
    eq(chatThreadShares.threadId, threadId),
    eq(chatThreadShares.organizationId, organizationId),
    eq(chatThreadShares.targetKind, CHAT_THREAD_SHARE_TARGET.matter),
  );

/** Whom a share covers, as its audit entry names it. */
type ShareAuditTarget =
  | { type: typeof CHAT_THREAD_SHARE_TARGET.member; userId: SafeId<"user"> }
  | { type: typeof CHAT_THREAD_SHARE_TARGET.matter };

type ShareAuditEventOptions = {
  threadId: SafeId<"chatThread">;
  workspaceId: SafeId<"workspace"> | null;
  target: ShareAuditTarget;
  event: ChatThreadShareEvent;
  role: {
    old: ChatThreadParticipantRole | null;
    new: ChatThreadParticipantRole | null;
  };
};

/** The audit entry for one change to a thread's shares, on the thread. */
export const shareAuditEvent = ({
  threadId,
  workspaceId,
  target,
  event,
  role,
}: ShareAuditEventOptions) =>
  ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: threadId,
    workspaceId,
    changes: { participantRole: role },
    metadata: {
      shareEvent: event,
      shareTarget: target.type,
      ...(target.type === CHAT_THREAD_SHARE_TARGET.member
        ? { participantUserId: target.userId }
        : {}),
    },
  }) satisfies AuditEvent;
