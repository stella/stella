import { panic } from "better-result";
import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_MESSAGE_REWRITE_KIND,
  CHAT_MESSAGE_REWRITE_KINDS,
  CHAT_MESSAGE_REWRITE_REMOVED_MAX,
  CHAT_THREAD_CONTEXT_MODE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  type ChatMessageEditMark,
  type ChatMessageRewriteKind,
  type ChatMessageRewriteMark,
  type ChatThreadContextMode,
  type ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
import {
  CHAT_MESSAGE_REWRITE_FATE,
  chatMessageRewrites,
  chatMessages,
  chatQueuedMessages,
  chatTurns,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

// Rewriting a shared thread's history (an edit of a message, or a
// regeneration of its answer) keeps what it replaced and removed, with the
// person who sent the rewrite: whoever may write the thread may rewrite
// anyone's message, and nothing anyone wrote or was answered is lost. A
// thread keeps them from its first shared rewrite on, and once it holds any,
// every later rewrite keeps too, so the latest edit it names stays true and
// its data scope keeps every matter the kept content draws on. A thread never
// shared keeps none: its owner rewrites their own history.

/**
 * Whether a rewrite of the thread keeps what it replaces: in a shared
 * thread, or one that already keeps rewrites. Takes the thread lock, under
 * which rewrites are kept.
 */
export const rewriteKeepsHistoryOnTx = async ({
  contextMode,
  threadId,
  tx,
}: {
  contextMode: ChatThreadContextMode;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<boolean> => {
  await lockChatThreadForTurnOnTx({ threadId, tx });
  if (contextMode === CHAT_THREAD_CONTEXT_MODE.shared) {
    return true;
  }
  const kept = await tx
    .select({ id: chatMessageRewrites.id })
    .from(chatMessageRewrites)
    .where(eq(chatMessageRewrites.threadId, threadId))
    .limit(1);
  return kept.length > 0;
};

/**
 * What a rewrite of a shared thread by `userId` waits for: another person's
 * unsettled turn (running, or waiting on its sender's answer, which is
 * theirs to give), or another person's queued messages, written after the
 * history it would replace. Takes the thread lock: the caller's reservation
 * takes it again, after this.
 */
export const sharedRewriteWaitsForOnTx = async ({
  threadId,
  tx,
  userId,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
}): Promise<"nothing" | "others-turn" | "others-queue"> => {
  await lockChatThreadForTurnOnTx({ threadId, tx });
  const othersTurn = await tx
    .select({ id: chatTurns.id })
    .from(chatTurns)
    .where(
      and(
        eq(chatTurns.threadId, threadId),
        inArray(chatTurns.status, [...ACTIVE_CHAT_TURN_STATUSES]),
        ne(chatTurns.userId, userId),
      ),
    )
    .limit(1);
  if (othersTurn.length > 0) {
    return "others-turn";
  }
  const othersQueued = await tx
    .select({ id: chatQueuedMessages.id })
    .from(chatQueuedMessages)
    .where(
      and(
        eq(chatQueuedMessages.threadId, threadId),
        ne(chatQueuedMessages.userId, userId),
      ),
    )
    .limit(1);
  return othersQueued.length > 0 ? "others-queue" : "nothing";
};

/** The refusal of a rewrite while other people's messages wait in the queue. */
export const rewriteWhileOthersQueuedError = () =>
  new HandlerError({
    status: 409,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.rewriteWhileQueued,
    message:
      "Someone else's messages are waiting in this chat's queue. Try again once they have been answered or removed.",
  });

/**
 * Keep the message a rewrite replaces and the messages after it that it
 * removes, as they stand, before the rewrite changes them: one row each under
 * one rewrite id, with `editorUserId`, the person whose send makes the
 * rewrite. A rewrite of someone else's message is audited, naming whose.
 * The caller holds the thread lock.
 */
export const keepChatMessageRewriteOnTx = async ({
  editorUserId,
  kind,
  recordAuditEvent,
  removedMessageIds,
  replacedMessageId,
  threadId,
  tx,
  workspaceId,
}: {
  editorUserId: SafeId<"user">;
  kind: ChatMessageRewriteKind;
  recordAuditEvent: AuditRecorder;
  removedMessageIds: readonly SafeId<"chatMessage">[];
  replacedMessageId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<void> => {
  const messageIds = [replacedMessageId, ...removedMessageIds];
  const kept = await tx
    .select({
      id: chatMessages.id,
      role: chatMessages.role,
      userId: chatMessages.userId,
      content: chatMessages.content,
      createdAt: chatMessages.createdAt,
    })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.threadId, threadId),
        inArray(chatMessages.id, messageIds),
      ),
    )
    .limit(messageIds.length);
  if (kept.length === 0) {
    return;
  }
  const rewriteId = createSafeId<"chatMessageRewrite">();
  await tx.insert(chatMessageRewrites).values(
    kept.map((message) => ({
      rewriteId,
      threadId,
      messageId: message.id,
      fate:
        message.id === replacedMessageId
          ? CHAT_MESSAGE_REWRITE_FATE.replaced
          : CHAT_MESSAGE_REWRITE_FATE.removed,
      kind,
      role: message.role,
      authorUserId: message.userId,
      editorUserId,
      content: message.content,
      messageCreatedAt: message.createdAt,
    })),
  );
  const others = [
    ...new Set(
      kept.flatMap((message) =>
        message.userId === editorUserId ? [] : [message.userId],
      ),
    ),
  ].toSorted();
  if (others.length > 0) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
      resourceId: replacedMessageId,
      workspaceId,
      metadata: {
        threadId,
        rewriteId,
        rewriteKind: kind,
        rewroteMessagesOf: others,
      },
    });
  }
};

/**
 * Members of the organization by id, with their display identity; anyone
 * who left it is a `former_member` named by id alone. One statement.
 */
export const readChatThreadPeopleOnTx = async ({
  organizationId,
  tx,
  userIds,
}: {
  organizationId: SafeId<"organization">;
  tx: Pick<Transaction, "select">;
  userIds: readonly string[];
}): Promise<(id: SafeId<"user">) => ChatThreadPerson> => {
  const wanted = [...new Set(userIds)];
  const found =
    wanted.length === 0
      ? []
      : await tx
          .select({
            id: authUser.id,
            name: authUser.name,
            image: authUser.image,
          })
          .from(authUser)
          .innerJoin(
            member,
            and(
              eq(member.userId, authUser.id),
              eq(member.organizationId, organizationId),
            ),
          )
          .where(inArray(authUser.id, wanted))
          .limit(wanted.length);
  const identities = new Map(found.map((row) => [row.id, row]));
  return (id) => {
    const identity = identities.get(id);
    return identity === undefined
      ? { type: "former_member", id }
      : { type: "member", id, name: identity.name, image: identity.image };
  };
};

/** The latest rewrite of each message, of `kinds`, as one JSON column per page row. */
const latestReplacedColumn = (
  threadId: SafeId<"chatThread">,
  kinds: readonly ChatMessageRewriteKind[],
) =>
  sql<unknown>`(
    SELECT json_build_object(
      'rewriteId', r.rewrite_id,
      'kind', r.kind,
      'editorId', r.editor_user_id,
      'editedAt', r.created_at
    )
    FROM ${chatMessageRewrites} r
    WHERE r.thread_id = ${threadId}
      -- Named in full: a select from one table renders its columns bare,
      -- and a bare id here would be the rewrite's own.
      AND r.message_id = ${chatMessages}.${sql.identifier(chatMessages.id.name)}
      AND r.fate = ${CHAT_MESSAGE_REWRITE_FATE.replaced}
      AND r.kind IN (${sql.join(
        kinds.map((kind) => sql`${kind}`),
        sql`, `,
      )})
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT 1
  )`;

/** The latest rewrite of each message, of either kind. */
export const latestRewriteColumn = (threadId: SafeId<"chatThread">) =>
  latestReplacedColumn(threadId, CHAT_MESSAGE_REWRITE_KINDS);

/** The latest edit of each message's text: who changed the text it shows. */
export const latestEditColumn = (threadId: SafeId<"chatThread">) =>
  latestReplacedColumn(threadId, [CHAT_MESSAGE_REWRITE_KIND.edit]);

const latestRewriteSchema = v.nullable(
  v.object({
    rewriteId: v.string(),
    kind: v.picklist(CHAT_MESSAGE_REWRITE_KINDS),
    editorId: v.nullable(v.string()),
    editedAt: v.string(),
  }),
);

type LatestRewrite = {
  rewriteId: string;
  kind: ChatMessageRewriteKind;
  /** Null once the editor's account is gone. */
  editorId: SafeId<"user"> | null;
  editedAt: string;
};

/** The latest rewrite a page row read with {@link latestRewriteColumn} or {@link latestEditColumn}. */
export const latestRewriteOf = (value: unknown): LatestRewrite | null => {
  const parsed = v.safeParse(latestRewriteSchema, value);
  if (!parsed.success) {
    return panic("Invalid chat message rewrite column");
  }
  const rewrite = parsed.output;
  return rewrite === null
    ? null
    : {
        rewriteId: rewrite.rewriteId,
        kind: rewrite.kind,
        editorId:
          rewrite.editorId === null
            ? null
            : brandPersistedUserId(rewrite.editorId),
        editedAt: new Date(rewrite.editedAt).toISOString(),
      };
};

/** A latest edit as the page names it. */
export const editMarkOf = (
  edit: LatestRewrite,
  personOf: (id: SafeId<"user">) => ChatThreadPerson,
): ChatMessageEditMark => ({
  rewriteId: edit.rewriteId,
  editor: edit.editorId === null ? null : personOf(edit.editorId),
  editedAt: edit.editedAt,
});

/** A latest rewrite as the page names it. */
export const rewriteMarkOf = (
  rewrite: LatestRewrite,
  personOf: (id: SafeId<"user">) => ChatThreadPerson,
): ChatMessageRewriteMark => ({
  rewriteId: rewrite.rewriteId,
  kind: rewrite.kind,
  editor: rewrite.editorId === null ? null : personOf(rewrite.editorId),
  editedAt: rewrite.editedAt,
});

/**
 * The rows of one rewrite of `messageId`: the message it replaced and the
 * messages after it that it removed, in thread order, and the rewrite of the
 * same message before it, if any, so older versions read one at a time. Row
 * security holds them to whoever may read the thread.
 */
export const readChatMessageRewriteOnTx = async ({
  messageId,
  rewriteId,
  threadId,
  tx,
}: {
  messageId: SafeId<"chatMessage">;
  rewriteId: SafeId<"chatMessageRewrite">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}) => {
  const rows = tx
    .select({
      messageId: chatMessageRewrites.messageId,
      fate: chatMessageRewrites.fate,
      kind: chatMessageRewrites.kind,
      role: chatMessageRewrites.role,
      authorUserId: chatMessageRewrites.authorUserId,
      editorUserId: chatMessageRewrites.editorUserId,
      content: chatMessageRewrites.content,
      messageCreatedAt: chatMessageRewrites.messageCreatedAt,
      createdAt: chatMessageRewrites.createdAt,
    })
    .from(chatMessageRewrites)
    .where(
      and(
        eq(chatMessageRewrites.threadId, threadId),
        eq(chatMessageRewrites.rewriteId, rewriteId),
      ),
    )
    .orderBy(
      chatMessageRewrites.messageCreatedAt,
      chatMessageRewrites.messageId,
    );
  // One rewrite keeps its replaced message and at most
  // `CHAT_MESSAGE_REWRITE_REMOVED_MAX` after it (`rewriteTooLongError`).
  const read = await readBounded(rows, CHAT_MESSAGE_REWRITE_REMOVED_MAX + 1);
  if (read.type === "overflow") {
    return panic(
      "A chat message rewrite kept more messages than a rewrite may",
    );
  }
  const replaced = read.rows.find(
    (row) =>
      row.messageId === messageId &&
      row.fate === CHAT_MESSAGE_REWRITE_FATE.replaced,
  );
  if (replaced === undefined) {
    return undefined;
  }
  const previous = (
    await tx
      .select({ rewriteId: chatMessageRewrites.rewriteId })
      .from(chatMessageRewrites)
      .where(
        and(
          eq(chatMessageRewrites.threadId, threadId),
          eq(chatMessageRewrites.messageId, messageId),
          eq(chatMessageRewrites.fate, CHAT_MESSAGE_REWRITE_FATE.replaced),
          // Resolved in the database, at the column's own precision.
          lt(
            chatMessageRewrites.createdAt,
            sql`(SELECT r.created_at FROM ${chatMessageRewrites} r WHERE r.thread_id = ${threadId} AND r.rewrite_id = ${rewriteId} AND r.message_id = ${messageId} AND r.fate = ${CHAT_MESSAGE_REWRITE_FATE.replaced} LIMIT 1)`,
          ),
        ),
      )
      .orderBy(
        desc(chatMessageRewrites.createdAt),
        desc(chatMessageRewrites.id),
      )
      .limit(1)
  ).at(0);
  return {
    replaced,
    removed: read.rows.filter((row) => row !== replaced),
    previousRewriteId: previous?.rewriteId ?? null,
  };
};

/** The refusal of a rewrite that would replace too many later messages. */
export const rewriteTooLongError = () =>
  new HandlerError({
    status: 409,
    code: CHAT_THREAD_SHARE_REFUSAL_CODE.rewriteTooLong,
    message: `This would replace more than ${String(CHAT_MESSAGE_REWRITE_REMOVED_MAX)} later messages of this shared chat. Start from a later message, or continue in your own chat.`,
  });
