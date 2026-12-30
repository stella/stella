import { Result } from "better-result";
import * as v from "valibot";

import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import { writeThreadSettings } from "@/api/handlers/chat/threads/write-settings";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { isUnavailableTextMarker } from "@/api/lib/case-law/withdrawn-copies";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  flushChatThreadSearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";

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

    // The list shows this in place of a title it could not check. Stored, it
    // would replace the real title for good.
    if (isUnavailableTextMarker(title)) {
      yield* Result.err(
        new HandlerError({
          status: 422,
          code: API_VALIDATION_ERROR_CODE,
          message:
            "This chat's title is temporarily unavailable. Choose a different title.",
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
    flushSearchRepairsAfterCommit({
      flush: flushChatThreadSearchRepairs,
      ids: [params.threadId],
      context: handlerErrorContext("renameThread.flushChatThreadSearchRepairs"),
    });

    return Result.ok({ title });
  },
);

export default renameThread;
