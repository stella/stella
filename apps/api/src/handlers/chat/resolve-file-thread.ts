import { Result } from "better-result";
import * as v from "valibot";

import {
  detachFileChats,
  type FileThreadLookupInput,
  lockFileChatThreadMapping,
} from "@/api/handlers/chat/file-thread-mapping";
import {
  createFileChatThread,
  loadResolvedThreadMessagePage,
} from "@/api/handlers/chat/file-thread-shared";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockFileChatStart } from "@/api/lib/db/aggregate-lock";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { PG_ERROR } from "@/api/lib/pg-error";
import { loadWebResearchMode } from "@/api/lib/web-search/load-org-keys";

const resolveFileThreadBodySchema = v.object({
  entityId: resourceIdSchema("entity"),
  fieldId: resourceIdSchema("field"),
  threadId: v.optional(resourceIdSchema("chatThread")),
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Resolves the conversation associated with a file without delivering stored bytes.",
  },
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  aggregateMutation: { type: "aggregate", aggregates: ["fileChatStart"] },
  body: resolveFileThreadBodySchema,
} satisfies WorkspaceHandlerConfig;

const resolveFileThread = createSafeHandler(
  config,
  async function* ({
    body,
    recordAuditEvent,
    safeDb,
    session,
    user,
    workspaceId,
    getOrgAISettings,
  }) {
    const { orgAIConfig } = await getOrgAISettings();
    const input: FileThreadLookupInput = {
      entityId: body.entityId,
      fieldId: body.fieldId,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      workspaceId,
    };

    const txResult = await safeDb(async (tx) => {
      const webResearch = await loadWebResearchMode(tx, input.organizationId);

      await lockFileChatStart(tx, input);
      // The left join deliberately preserves a visible mapping whose historical
      // thread is hidden by chat-thread RLS, so that branch can tell it from a
      // file without a chat.
      const mapping = await lockFileChatThreadMapping(tx, input);
      const existing = mapping?.thread;

      if (existing) {
        const messagePage = await loadResolvedThreadMessagePage({
          tx,
          thread: existing,
          userId: input.userId,
          organizationId: input.organizationId,
          orgAIConfig,
          webResearch,
        });

        return {
          ok: true as const,
          chatThreadId: existing.id,
          messagePage,
        };
      }

      if (mapping !== undefined) {
        // A readable chat comes first, so none of the file's chats is. Keep the
        // inaccessible historical threads and their links intact, but detach
        // the links. The file can then point to a new B-scoped thread that the
        // current user may actually open.
        await detachFileChats(tx, input, recordAuditEvent);
      }

      return await createFileChatThread({
        tx,
        input,
        recordAuditEvent,
        orgAIConfig,
        webResearch,
        requestedThreadId: body.threadId,
      });
    });

    if (Result.isError(txResult)) {
      if (
        !DatabaseError.is(txResult.error) ||
        txResult.error.code !== PG_ERROR.UNIQUE_VIOLATION
      ) {
        return yield* Result.err(txResult.error);
      }

      const recovered = yield* Result.await(
        safeDb(async (tx) => {
          const webResearch = await loadWebResearchMode(
            tx,
            input.organizationId,
          );

          const mapping = await lockFileChatThreadMapping(tx, input);
          if (!mapping?.thread) {
            return null;
          }

          const messagePage = await loadResolvedThreadMessagePage({
            tx,
            thread: mapping.thread,
            userId: input.userId,
            organizationId: input.organizationId,
            orgAIConfig,
            webResearch,
          });

          return { chatThreadId: mapping.thread.id, messagePage };
        }),
      );

      if (recovered) {
        return Result.ok({
          threadId: recovered.chatThreadId,
          ...recovered.messagePage,
        });
      }

      return yield* Result.err(
        new HandlerError({
          status: 404,
          message: "File not found",
        }),
      );
    }

    if (!txResult.value.ok) {
      return yield* Result.err(
        new HandlerError({
          status: txResult.value.status,
          message: txResult.value.message,
        }),
      );
    }

    return Result.ok({
      threadId: txResult.value.chatThreadId,
      ...txResult.value.messagePage,
    });
  },
);

export default resolveFileThread;
