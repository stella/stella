import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import { CHAT_TITLE_SOURCE, chatThreads } from "@/api/db/schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { upsertChatThreadSearchDocument } from "@/api/lib/search/index-chat";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Set the title of one of your own chat threads. The new title is marked " +
    "as user-chosen, so automatic title generation can never overwrite it " +
    "afterwards. A thread that does not exist in the requested scope is a " +
    "404: this never creates one.",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "chat_thread_ui",
    consumesServices: false,
  },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({ workspaceId: v.optional(resourceIdSchema("workspace")) }),
  body: v.object({
    title: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  }),
} satisfies HandlerConfig;

// Renames a chat thread's title. Kept as its own slice (not folded into
// `updateThread`, which owns the web-search flag) so each PATCH carries one
// intent rather than a set of optional payload fields. Updates only an
// existing row scoped to the caller's org/user/workspace; a missing thread
// is a 404 rather than an upsert, so a rename never conjures an empty thread.
const renameThread = createSafeRootHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    body,
    query: { workspaceId },
    params,
    safeDb,
    session,
    user,
    recordAuditEvent,
  }) {
    const title = body.title.trim();
    if (title.length === 0) {
      yield* Result.err(
        new HandlerError({
          status: 400,
          message: "Chat thread title must not be empty",
        }),
      );
    }

    const scope = yield* resolveChatScope({
      admitted: "active",
      getWorkspaceAccess,
      workspaceId,
    });

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const threadPredicate = () =>
          and(
            eq(chatThreads.id, params.threadId),
            eq(chatThreads.organizationId, session.activeOrganizationId),
            eq(chatThreads.userId, user.id),
            scope.scope === "workspace"
              ? eq(chatThreads.workspaceId, scope.workspaceId)
              : isNull(chatThreads.workspaceId),
          );

        const [existing] = await tx
          .select({ id: chatThreads.id, titleSource: chatThreads.titleSource })
          .from(chatThreads)
          .where(threadPredicate())
          .limit(1);

        if (!existing) {
          return [];
        }

        // Stamp titleSource="user" so the fire-and-forget AI title generator
        // (which only replaces "default") can never overwrite this rename,
        // even when it lands after a just-created thread's rename.
        await tx
          .update(chatThreads)
          .set({ title, titleSource: CHAT_TITLE_SOURCE.USER })
          .where(threadPredicate());

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
          resourceId: existing.id,
          workspaceId: scope.scope === "workspace" ? scope.workspaceId : null,
          changes: {
            titleChanged: { old: false, new: true },
            titleSource: {
              old: existing.titleSource,
              new: CHAT_TITLE_SOURCE.USER,
            },
          },
        });

        return [{ id: existing.id }];
      }, defaultDatabaseRetry),
    );

    if (result.length === 0) {
      yield* Result.err(
        new HandlerError({
          status: 404,
          message: "Chat thread not found",
        }),
      );
    }

    // Re-index so global search finds the thread by its new title. Fire-and-
    // forget after the rename commits: indexing must never block or fail the
    // rename. Mirrors generate-thread-title.ts and send-message.ts.
    detached(
      async () =>
        upsertChatThreadSearchDocument(params.threadId).catch(
          createErrorCapture(
            handlerErrorContext("renameThread.upsertChatThreadSearchDocument"),
          ),
        ),
      "thread-rename.index-thread",
    );

    return Result.ok({ title });
  },
);

export default renameThread;
