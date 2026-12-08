import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type {
  ChatMessageRewriteKind,
  ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { projectPageRowsOnTx } from "@/api/handlers/chat/message-page";
import type { ClientMessage } from "@/api/handlers/chat/message-page";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { callerVisibleKeptMessage } from "@/api/handlers/chat/thread-shares/reader-view";
import {
  readChatMessageRewriteOnTx,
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
    rewriteId: resourceIdSchema("chatMessageRewrite"),
  }),
} satisfies HandlerConfig;

/** A message a rewrite kept, as the caller sees it, with who wrote it. */
type KeptMessage = {
  message: ClientMessage;
  /** Null once the author's account is deleted. */
  author: ChatThreadPerson | null;
};

/** Who rewrote the message, how and when, and the rewrite before it. */
type ChatMessageRewriteHeader = {
  rewriteId: string;
  kind: ChatMessageRewriteKind;
  /** Null once the editor's account is deleted. */
  editor: ChatThreadPerson | null;
  editedAt: string;
  /** The same message's rewrite before this one; null for its first. */
  previousRewriteId: string | null;
};

const notFound = (message: string) =>
  new HandlerError({ status: 404, code: "not_found", message });

/**
 * One rewrite (an edit or a regeneration) of a message of a shared thread:
 * who sent it and when, what the message said before it (`replaced`), the
 * answers and later messages it replaced (`removed`, in thread order), and
 * the id of the rewrite before it, to read older versions one at a time.
 * For the thread's owner and anyone it is shared with; each kept message is
 * whole only for its author, as the thread's pages show messages.
 */
const getMessageRewrite = createSafeRootHandler(
  config,
  async function* ({
    params: { threadId, messageId, rewriteId },
    safeDb,
    session,
    user,
  }) {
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
          abortTransaction(notFound("Chat thread not found"));
        }
        const rewrite = await readChatMessageRewriteOnTx({
          messageId,
          rewriteId,
          threadId,
          tx,
        });
        if (rewrite === undefined) {
          abortTransaction(notFound("Chat message rewrite not found"));
        }
        const kept = [rewrite.replaced, ...rewrite.removed];
        const messages = await projectPageRowsOnTx({
          rows: kept.map((row) => ({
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
          userIds: [
            rewrite.replaced.editorUserId,
            ...kept.map((row) => row.authorUserId),
          ].flatMap((id) => (id === null ? [] : [id])),
        });
        return { kept, messages, personOf, rewrite };
      }),
    );
    const personOrNull = (id: string | null) =>
      id === null ? null : read.personOf(brandPersistedUserId(id));
    const keptMessages = read.kept.flatMap((row, index): KeptMessage[] => {
      const message = read.messages.at(index);
      return message === undefined
        ? []
        : [
            {
              message: callerVisibleKeptMessage({
                authorId: row.authorUserId,
                callerId: user.id,
                message,
              }),
              author: personOrNull(row.authorUserId),
            },
          ];
    });
    const [replaced, ...removed] = keptMessages;
    if (replaced === undefined) {
      return Result.err(notFound("Chat message rewrite not found"));
    }
    const header = {
      rewriteId,
      kind: read.rewrite.replaced.kind,
      editor: personOrNull(read.rewrite.replaced.editorUserId),
      editedAt: read.rewrite.replaced.createdAt.toISOString(),
      previousRewriteId: read.rewrite.previousRewriteId,
    };
    return Result.ok({
      ...(header satisfies AssertNoExtraFields<
        typeof header,
        ChatMessageRewriteHeader
      >),
      replaced,
      removed,
    });
  },
);

export default getMessageRewrite;
