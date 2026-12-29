import { Result } from "better-result";
import * as v from "valibot";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import { expectedThreadSchema } from "@/api/handlers/chat/chat-schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import { chatThreadNotFound } from "@/api/handlers/chat/queue/shared";
import { writeThreadSettings } from "@/api/handlers/chat/threads/write-settings";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Turn web search on or off for one of your own chat threads. Unlike " +
    "chat.threads.rename this is an upsert: when no thread exists under that " +
    "id it is created as an empty placeholder carrying the flag, so a draft " +
    "can record the setting before its first message is sent.",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "assistant_chat",
    consumesServices: false,
  },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({ workspaceId: v.optional(resourceIdSchema("workspace")) }),
  body: v.object({
    expectedThread: expectedThreadSchema,
    webSearchEnabled: v.boolean(),
  }),
} satisfies HandlerConfig;

const updateThread = createSafeRootHandler(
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
            {
              type: "webSearch",
              expectedThread: body.expectedThread,
              webSearchEnabled: body.webSearchEnabled,
            },
          ),
        defaultDatabaseRetry,
      ),
    );

    if (!result) {
      yield* Result.err(chatThreadNotFound());
    }

    return Result.ok({ webSearchEnabled: body.webSearchEnabled });
  },
);

export default updateThread;
