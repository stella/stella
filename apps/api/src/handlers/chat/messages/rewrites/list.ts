import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type {
  ChatMessageRewriteKind,
  ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { CHAT_MESSAGE_REWRITE_FATE, chatThreads } from "@/api/db/schema";
import { projectPageRowsOnTx } from "@/api/handlers/chat/message-page";
import type { ClientMessage } from "@/api/handlers/chat/message-page";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { callerVisibleKeptMessage } from "@/api/handlers/chat/thread-shares/reader-view";
import {
  readChatMessageRewriteRowsOnTx,
  readChatThreadPeopleOnTx,
} from "@/api/handlers/chat/thread-shares/rewrites";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AssertNoExtraFields } from "@/api/lib/projection-totality";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    messageId: resourceIdSchema("chatMessage"),
  }),
} satisfies HandlerConfig;

/** A message a rewrite kept, as the caller sees it, with who wrote it. */
type KeptMessage = {
  message: ClientMessage;
  /** Null once the author's account is deleted. */
  author: ChatThreadPerson | null;
};

/**
 * One rewrite of the message: who sent it and when, the message as it stood
 * before (`replaced`), and the messages after it that it removed, in thread
 * order.
 */
type ChatMessageRewrite = {
  rewriteId: string;
  kind: ChatMessageRewriteKind;
  /** Null once the editor's account is deleted. */
  editor: ChatThreadPerson | null;
  editedAt: string;
  replaced: KeptMessage;
  removed: KeptMessage[];
};

const threadNotFound = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Chat thread not found",
  });

/**
 * What a message of a shared thread was before each of its rewrites (edits,
 * regenerations), newest first, at most `CHAT_MESSAGE_REWRITES_PAGE_SIZE`,
 * with the answers each rewrite replaced. For the thread's owner and anyone
 * it is shared with; each kept message is whole only for its author, as the
 * thread's pages show messages.
 */
const getMessageRewrites = createSafeRootHandler(
  config,
  async function* ({ params: { threadId, messageId }, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const reader = { organizationId, userId: user.id };
    const read = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const thread = (
          await tx
            .select({ ownerUserId: chatThreads.userId })
            .from(chatThreads)
            .where(
              and(
                eq(chatThreads.id, threadId),
                readableChatThreadPredicate(reader),
              ),
            )
            .limit(1)
        ).at(0);
        if (thread === undefined) {
          abortTransaction(threadNotFound());
        }
        const rows = await readChatMessageRewriteRowsOnTx({
          messageId,
          threadId,
          tx,
        });
        const messages = await projectPageRowsOnTx({
          rows: rows.map((row) => ({
            content: row.content,
            createdAt: row.messageCreatedAt,
            id: row.messageId,
            revision: 0,
            role: row.role,
          })),
          threadId,
          tx,
          userId: brandPersistedUserId(thread.ownerUserId),
        });
        const personOf = await readChatThreadPeopleOnTx({
          organizationId,
          tx,
          userIds: rows.flatMap((row) =>
            [row.authorUserId, row.editorUserId].flatMap((id) =>
              id === null ? [] : [id],
            ),
          ),
        });
        return { messages, personOf, rows };
      }),
    );
    const personOrNull = (id: string | null) =>
      id === null ? null : read.personOf(brandPersistedUserId(id));
    const rewrites = new Map<string, ChatMessageRewrite>();
    const removedOf = new Map<string, KeptMessage[]>();
    for (const [index, row] of read.rows.entries()) {
      const message = read.messages.at(index);
      if (message === undefined) {
        continue;
      }
      const kept: KeptMessage = {
        message: callerVisibleKeptMessage({
          authorId: row.authorUserId,
          callerId: user.id,
          message,
        }),
        author: personOrNull(row.authorUserId),
      };
      // One list per rewrite, shared by its replaced message's entry.
      let removed = removedOf.get(row.rewriteId);
      if (removed === undefined) {
        removed = [];
        removedOf.set(row.rewriteId, removed);
      }
      if (row.fate === CHAT_MESSAGE_REWRITE_FATE.replaced) {
        const rewrite = {
          rewriteId: row.rewriteId,
          kind: row.kind,
          editor: personOrNull(row.editorUserId),
          editedAt: row.createdAt.toISOString(),
          replaced: kept,
          removed,
        };
        rewrites.set(
          row.rewriteId,
          rewrite satisfies AssertNoExtraFields<
            typeof rewrite,
            ChatMessageRewrite
          >,
        );
      } else {
        removed.push(kept);
      }
    }
    return Result.ok({ rewrites: [...rewrites.values()] });
  },
);

export default getMessageRewrites;
