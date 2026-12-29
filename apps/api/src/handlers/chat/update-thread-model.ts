import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { chatRunTargetSchema } from "@stll/api-contract/chat-run-target";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db-types";
import { chatThreads } from "@/api/db/schema";
import { expectedThreadSchema } from "@/api/handlers/chat/chat-schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import { chatThreadNotFound } from "@/api/handlers/chat/queue/shared";
import { writeThreadSettings } from "@/api/handlers/chat/threads/write-settings";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  decodeChatModelSelection,
  isChatModelReasoningEffortAvailable,
  isChatModelSelectionAvailable,
} from "@/api/lib/chat-model-selection";
import {
  chatRunTargetOf,
  storedChatRunTarget,
} from "@/api/lib/chat/run-target";
import {
  chatThreadCoworkSharedColumn,
  localRunUnavailableWhileCoworkingError,
} from "@/api/lib/chat/thread-access";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * A thread someone co-works in runs only in the cloud; the shared scope trigger
 * refuses the write too, this answers it as the typed refusal.
 */
const refuseCoworkedComputer = async (
  threadId: SafeId<"chatThread">,
  runTarget: ReturnType<typeof storedChatRunTarget> | undefined,
  safeDb: SafeDb,
) => {
  // A cloud target, or none named, cannot run on a computer.
  const local = runTarget === undefined ? null : runTarget.chatLocalRunTarget;
  if (local === null) {
    return Result.ok(undefined);
  }
  const coworked = await safeDb(
    async (tx) =>
      (
        await tx
          .select({ coworkShared: chatThreadCoworkSharedColumn() })
          .from(chatThreads)
          .where(eq(chatThreads.id, threadId))
          .limit(1)
      ).at(0)?.coworkShared === true,
  );
  if (Result.isError(coworked)) {
    return Result.err(coworked.error);
  }
  return coworked.value
    ? Result.err(localRunUnavailableWhileCoworkingError())
    : Result.ok(undefined);
};

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({ workspaceId: v.optional(resourceIdSchema("workspace")) }),
  body: v.object({
    expectedThread: expectedThreadSchema,
    model: v.union([v.pipe(v.string(), v.maxLength(256)), v.null()]),
    reasoningEffort: v.optional(
      v.union([
        v.literal("none"),
        v.literal("minimal"),
        v.literal("low"),
        v.literal("medium"),
        v.literal("high"),
        v.literal("xhigh"),
        v.literal("max"),
        v.null(),
      ]),
    ),
    /**
     * Where the thread's turns run, kept so a reload shows the same choice.
     * Omitted leaves the stored target as it is.
     */
    runTarget: v.optional(chatRunTargetSchema),
  }),
} satisfies HandlerConfig;

const updateThreadModel = createSafeRootHandler(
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
    getOrgAISettings,
  }) {
    const { model } = body;
    const reasoningEffort = body.reasoningEffort ?? null;
    const runTarget =
      body.runTarget === undefined
        ? undefined
        : storedChatRunTarget(body.runTarget);
    if (model === null && reasoningEffort !== null) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Auto model selection cannot specify reasoning effort",
        }),
      );
    }
    if (model !== null) {
      const { orgAIConfig } = await getOrgAISettings();
      const decoded = decodeChatModelSelection(model);
      if (
        !decoded ||
        !isChatModelSelectionAvailable({ ...decoded, orgAIConfig }) ||
        (reasoningEffort !== null &&
          !isChatModelReasoningEffortAvailable({
            ...decoded,
            orgAIConfig,
            reasoningEffort,
          }))
      ) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Unknown or unavailable chat model selection",
          }),
        );
      }
    }

    const scope = yield* resolveChatScope({
      admitted: "active",
      getWorkspaceAccess,
      workspaceId,
    });

    yield* await refuseCoworkedComputer(params.threadId, runTarget, safeDb);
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
              type: "model",
              expectedThread: body.expectedThread,
              settings: {
                chatModel: model,
                chatReasoningEffort: reasoningEffort,
                runTarget,
              },
            },
          ),
        defaultDatabaseRetry,
      ),
    );

    if (!result) {
      yield* Result.err(chatThreadNotFound());
    }

    return Result.ok({
      model,
      reasoningEffort,
      ...(runTarget === undefined
        ? {}
        : { runTarget: chatRunTargetOf(runTarget) }),
    });
  },
);

export default updateThreadModel;
