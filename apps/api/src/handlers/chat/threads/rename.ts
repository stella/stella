import { Result } from "better-result";
import * as v from "valibot";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import { writeThreadSettings } from "@/api/handlers/chat/threads/write-settings";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { flushChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-flush";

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
      safeDb(
        async (tx) =>
          await writeThreadSettings(
            tx,
            {
              recordAuditEvent,
              organizationId: session.activeOrganizationId,
              userId: user.id,
              threadId: params.threadId,
              scope,
            },
            { type: "rename", title },
          ),
        defaultDatabaseRetry,
      ),
    );

    if (!result) {
      yield* Result.err(
        new HandlerError({
          status: 404,
          message: "Chat thread not found",
        }),
      );
    }

    // Acceleration only: the rename committed its search mark, and the
    // standing drain repairs whatever a lost flush leaves behind.
    afterCommit(() => {
      // recovered-by: search.repairProjections
      detached(
        async () =>
          flushChatThreadSearchRepairs([params.threadId]).catch(
            createErrorCapture(
              handlerErrorContext("renameThread.flushChatThreadSearchRepairs"),
            ),
          ),
        "thread-rename.flush-search-repairs",
      );
    });

    return Result.ok({ title });
  },
);

export default renameThread;
