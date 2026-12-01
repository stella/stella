import { Result } from "better-result";
import * as v from "valibot";

import {
  assertChatThreadScopeMatches,
  resolveChatScope,
} from "@/api/handlers/chat/chat-scope";
import {
  decodeMessagePageCursor,
  loadChatMessagePage,
} from "@/api/handlers/chat/message-page";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Page backwards through one of your own chat threads using the " +
    "olderCursor a previous read returned. Returns only the message page and " +
    "the next cursor, without the thread settings and context estimate that " +
    "chat.messages.list carries. The thread must be yours and the matterId " +
    "scope must match the one it was created in.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "assistant_chat",
    consumesServices: false,
  },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({
    before: v.pipe(v.string(), v.maxLength(128)),
    workspaceId: v.optional(resourceIdSchema("workspace")),
  }),
} satisfies HandlerConfig;

const getOlderMessages = createSafeRootHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    params: { threadId },
    query: { before, workspaceId },
    safeDb,
    user,
  }) {
    const scope = yield* resolveChatScope({
      admitted: "active-or-archived",
      getWorkspaceAccess,
      workspaceId,
    });

    // Reproduce get-messages' ownership + scope checks before reading any
    // messages: the thread must belong to the caller, and the persisted
    // scope must match the requested one. Skipping this would let a caller
    // page another user's (or another scope's) messages by id (IDOR).
    const thread = yield* Result.await(
      safeDb((tx) =>
        tx.query.chatThreads.findFirst({
          where: {
            id: { eq: threadId },
            userId: { eq: user.id },
          },
          columns: { workspaceId: true },
        }),
      ),
    );

    if (!thread) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Chat thread not found",
        }),
      );
    }

    yield* assertChatThreadScopeMatches({
      persistedWorkspaceId: thread.workspaceId ?? null,
      scope,
    });

    const cursor = decodeMessagePageCursor(before);
    if (!cursor) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Invalid pagination cursor",
        }),
      );
    }

    const page = yield* Result.await(
      loadChatMessagePage({
        safeDb,
        threadId,
        userId: user.id,
        before: cursor,
      }),
    );

    return Result.ok({
      messages: page.messages,
      olderCursor: page.olderCursor,
    });
  },
);

export default getOlderMessages;
