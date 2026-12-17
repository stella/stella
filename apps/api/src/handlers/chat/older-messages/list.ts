import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { chatThreads } from "@/api/db/schema";
import {
  assertChatThreadScopeMatches,
  resolveChatScope,
} from "@/api/handlers/chat/chat-scope";
import {
  decodeMessagePageCursor,
  loadChatMessagePage,
} from "@/api/handlers/chat/message-page";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { readChatThreadAuthorshipOnTx } from "@/api/handlers/chat/thread-shares/authorship";
import { callerVisibleMessages } from "@/api/handlers/chat/thread-shares/reader-view";
import { refreshSkillLawNotices } from "@/api/lib/agent-skills/chat-law-notices";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Page backwards through a chat thread you own or that is shared with " +
    "you, using the olderCursor a previous read returned. Returns only the " +
    "message page, who wrote each message of a shared thread (authorship), " +
    "and the next cursor, without the thread settings and " +
    "context estimate that chat.messages.list carries. The matterId scope " +
    "must match the one the thread was created in.",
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
    memberRole,
    scopedDb,
    params: { threadId },
    query: { before, workspaceId },
    safeDb,
    session,
    user,
  }) {
    const scope = yield* resolveChatScope({
      admitted: "active-or-archived",
      getWorkspaceAccess,
      workspaceId,
    });

    // Reproduce get-messages' access + scope checks before reading any
    // messages: the caller must own the thread or be covered by one of its
    // shares, and the persisted scope must match the requested one. Skipping
    // this would let a caller page another user's (or another scope's)
    // messages by id (IDOR).
    const thread = yield* Result.await(
      safeDb(async (tx) =>
        (
          await tx
            .select({
              ownerUserId: chatThreads.userId,
              workspaceId: chatThreads.workspaceId,
            })
            .from(chatThreads)
            .where(
              and(
                eq(chatThreads.id, threadId),
                readableChatThreadPredicate({
                  organizationId: session.activeOrganizationId,
                  userId: user.id,
                }),
              ),
            )
            .limit(1)
        ).at(0),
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

    const ownerUserId = brandPersistedUserId(thread.ownerUserId);
    const page = yield* Result.await(
      loadChatMessagePage({
        safeDb,
        threadId,
        userId: ownerUserId,
        before: cursor,
      }),
    );
    // Decided by the page's own snapshot: a thread first shared after the
    // thread read may hold a new co-worker's message on this page. A private
    // thread names no one, so its page pays for no lookup.
    const authorship = page.shared
      ? yield* Result.await(
          safeDb(
            async (tx) =>
              await readChatThreadAuthorshipOnTx({
                tx,
                organizationId: session.activeOrganizationId,
                threadId,
                ownerUserId,
                messageIds: page.messages.map((message) => message.id),
              }),
          ),
        )
      : ({ type: "private" } as const);

    return Result.ok({
      /** Who wrote the page, for a shared thread (`ChatThreadAuthorship`). */
      authorship,
      messages: await refreshSkillLawNotices(
        { scopedDb, memberRole, organizationId: session.activeOrganizationId },
        callerVisibleMessages({
          authorship,
          callerId: user.id,
          messages: page.messages,
        }),
      ),
      olderCursor: page.olderCursor,
    });
  },
);

export default getOlderMessages;
