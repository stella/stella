import { panic } from "better-result";
import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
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
  CHAT_MESSAGE_REWRITE_KEPT_FOR,
  chatMessageRevisions,
  chatMessageRewrites,
  chatMessages,
  chatQueuedMessages,
  chatThreads,
  chatTurns,
} from "@/api/db/schema";
import type { ChatMessageRewriteKeptFor } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  chatThreadHeld,
  lockChatThreadForHistoryRewrite,
} from "@/api/lib/workspaces/legal-holds/holds";

// Rewriting a shared thread's history (an edit of a message, or a
// regeneration of its answer) keeps what it replaced and removed, with the
// person who sent the rewrite: whoever may write the thread may rewrite
// anyone's message, and nothing anyone wrote or was answered is lost. A
// thread keeps them from its first shared rewrite on, and once it holds any,
// every later rewrite keeps too, so the latest edit it names stays true and
// its data scope keeps every matter the kept content draws on. The owner of a
// thread never shared rewrites their own history, and keeps none of it unless
// an active legal hold retains the chat: then the same copies are kept, for
// the hold alone, and the owner's send goes on as it would without one.

/** What a rewrite of a thread's history keeps of what it replaces. */
export type ChatRewriteKeeping =
  /** The thread's edit history, which its readers see. */
  | { type: "edit-history"; held: boolean }
  /** Copies for the legal hold that retains the chat. */
  | { type: "held" }
  /** Nothing; the thread may hold copies an earlier rewrite kept. */
  | { type: "nothing"; holdsCopies: boolean };

/** Whether the thread holds kept messages, of any kind or of `keptFor`. */
const threadHoldsCopies = (
  threadId: SafeId<"chatThread">,
  keptFor?: ChatMessageRewriteKeptFor,
) =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${chatMessageRewrites} WHERE ${and(
    eq(chatMessageRewrites.threadId, threadId),
    keptFor === undefined
      ? undefined
      : eq(chatMessageRewrites.keptFor, keptFor),
  )})`;

/**
 * What a rewrite of the thread keeps: its edit history in a shared thread, or
 * one that already has an edit history; copies for the hold in a private
 * thread an active legal hold retains. Takes the thread lock, under which
 * messages are kept, after the organization's hold fence; what it reads, one
 * statement later, sees every hold placed before that fence.
 */
export const chatRewriteKeepingOnTx = async ({
  contextMode,
  organizationId,
  threadId,
  tx,
}: {
  contextMode: ChatThreadContextMode;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<ChatRewriteKeeping> => {
  await lockChatThreadForHistoryRewrite({ tx, organizationId, threadId });
  const thread = (
    await tx
      .select({
        held: chatThreadHeld,
        holdsCopies: threadHoldsCopies(threadId),
        holdsEditHistory: threadHoldsCopies(
          threadId,
          CHAT_MESSAGE_REWRITE_KEPT_FOR.thread,
        ),
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
      .limit(1)
  ).at(0);
  if (
    contextMode === CHAT_THREAD_CONTEXT_MODE.shared ||
    thread?.holdsEditHistory === true
  ) {
    return { type: "edit-history", held: thread?.held === true };
  }
  return thread?.held === true
    ? { type: "held" }
    : { type: "nothing", holdsCopies: thread?.holdsCopies === true };
};

/**
 * What a rewrite of a shared thread by `userId` waits for: another person's
 * unsettled turn (running, or waiting on its sender's answer, which is
 * theirs to give), or another person's queued messages, written after the
 * history it would replace. The caller holds the thread lock
 * (`chatRewriteKeepingOnTx`).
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

type KeptMessageColumns = {
  editorUserId: SafeId<"user">;
  fate: SQL;
  keptFor: ChatMessageRewriteKeptFor;
  kind: ChatMessageRewriteKind;
  rewriteId: SafeId<"chatMessageRewrite">;
};

/** The columns of a kept row that its source row does not name. */
const keptMessageColumns = ({
  editorUserId,
  fate,
  keptFor,
  kind,
  rewriteId,
}: KeptMessageColumns) => ({
  id: sql`gen_random_uuid()`.as("id"),
  rewriteId: sql`${rewriteId}::uuid`.as("rewrite_id"),
  threadId: chatMessages.threadId,
  messageId: chatMessages.id,
  fate: fate.as("fate"),
  kind: sql`${kind}::text`.as("kind"),
  keptFor: sql`${keptFor}::text`.as("kept_for"),
  role: chatMessages.role,
  editorUserId: sql`${editorUserId}::text`.as("editor_user_id"),
  messageCreatedAt: chatMessages.createdAt,
  createdAt: sql`statement_timestamp()`.as("created_at"),
  keptInTransaction: sql`pg_current_xact_id()`.as("kept_in_transaction"),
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
  keptFor,
  kind,
  recordAuditEvent,
  removedMessageIds,
  replacedMessageId,
  threadId,
  tx,
  workspaceId,
}: {
  editorUserId: SafeId<"user">;
  keptFor: ChatMessageRewriteKeptFor;
  kind: ChatMessageRewriteKind;
  recordAuditEvent: AuditRecorder;
  removedMessageIds: readonly SafeId<"chatMessage">[];
  replacedMessageId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<void> => {
  const messageIds = [replacedMessageId, ...removedMessageIds];
  const rewriteId = createSafeId<"chatMessageRewrite">();
  const kept = await tx
    .insert(chatMessageRewrites)
    .select(
      tx
        .select({
          ...keptMessageColumns({
            editorUserId,
            fate: sql`CASE WHEN ${chatMessages.id} = ${replacedMessageId} THEN ${CHAT_MESSAGE_REWRITE_FATE.replaced} ELSE ${CHAT_MESSAGE_REWRITE_FATE.removed} END`,
            keptFor,
            kind,
            rewriteId,
          }),
          authorUserId: chatMessages.userId,
          content: chatMessages.content,
        })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.threadId, threadId),
            inArray(chatMessages.id, messageIds),
          ),
        ),
    )
    .returning({ userId: chatMessageRewrites.authorUserId });
  const others = [
    ...new Set(
      kept.flatMap((message) =>
        message.userId === null || message.userId === editorUserId
          ? []
          : [message.userId],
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
 * Keep what a rewrite of a held chat removes besides the messages: the
 * earlier versions of an edited answer, which its row's deletion cascades.
 * One row for each version, dated by the edit that replaced it.
 */
const keepRemovedRevisionsOnTx = async ({
  editorUserId,
  kind,
  removedMessageIds,
  threadId,
  tx,
}: {
  editorUserId: SafeId<"user">;
  kind: ChatMessageRewriteKind;
  removedMessageIds: readonly SafeId<"chatMessage">[];
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  // audit: skip - a copy kept for the hold; the caller audits the removal.
  await tx.insert(chatMessageRewrites).select(
    tx
      .select({
        ...keptMessageColumns({
          editorUserId,
          fate: sql`${CHAT_MESSAGE_REWRITE_FATE.removed}::text`,
          keptFor: CHAT_MESSAGE_REWRITE_KEPT_FOR.legalHold,
          kind,
          rewriteId: createSafeId<"chatMessageRewrite">(),
        }),
        authorUserId: chatMessageRevisions.createdBy,
        content: chatMessageRevisions.content,
        messageCreatedAt: chatMessageRevisions.createdAt,
      })
      .from(chatMessageRevisions)
      .innerJoin(
        chatMessages,
        and(
          eq(chatMessages.id, chatMessageRevisions.messageId),
          eq(chatMessages.threadId, chatMessageRevisions.threadId),
        ),
      )
      .where(
        and(
          eq(chatMessageRevisions.threadId, threadId),
          inArray(chatMessageRevisions.messageId, [...removedMessageIds]),
        ),
      ),
  );
};

/**
 * Keep what a rewrite is about to replace and remove, as `keeping` (read
 * under the thread lock by `chatRewriteKeepingOnTx`) says.
 */
export const keepRewrittenHistoryOnTx = async ({
  keeping,
  ...rewrite
}: Omit<Parameters<typeof keepChatMessageRewriteOnTx>[0], "keptFor"> & {
  keeping: ChatRewriteKeeping;
}): Promise<void> => {
  switch (keeping.type) {
    case "nothing":
      return;
    case "edit-history":
      await keepChatMessageRewriteOnTx({
        ...rewrite,
        keptFor: CHAT_MESSAGE_REWRITE_KEPT_FOR.thread,
      });
      if (!keeping.held) {
        return;
      }
      break;
    case "held":
      await keepChatMessageRewriteOnTx({
        ...rewrite,
        keptFor: CHAT_MESSAGE_REWRITE_KEPT_FOR.legalHold,
      });
      break;
    default:
      keeping satisfies never;
      panic("Unhandled chat rewrite keeping");
  }
  if (rewrite.removedMessageIds.length > 0) {
    await keepRemovedRevisionsOnTx(rewrite);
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
      AND r.kept_for = ${CHAT_MESSAGE_REWRITE_KEPT_FOR.thread}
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
 * security holds them to whoever may read the thread; copies kept for a legal
 * hold are no part of its edit history.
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
        eq(chatMessageRewrites.keptFor, CHAT_MESSAGE_REWRITE_KEPT_FOR.thread),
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
          eq(chatMessageRewrites.keptFor, CHAT_MESSAGE_REWRITE_KEPT_FOR.thread),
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
