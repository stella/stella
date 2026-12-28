import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import type { OwnedResult } from "@stll/api-contract/ai-execution";
import type { ChatBackgroundAbsence } from "@stll/api-contract/chat-background-absence";

import type { SafeDb } from "@/api/db/safe-db-types";
import { chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  absenceOf,
  barredAbsence,
  NOT_FOR_THIS_CHAT,
} from "@/api/handlers/chat/background-absence";
import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import {
  assertChatThreadScopeMatches,
  resolveChatScope,
} from "@/api/handlers/chat/chat-scope";
import {
  generateThreadRecapText,
  isThreadStaleForRecap,
  RECAP_MIN_MESSAGE_COUNT,
  RECAP_PROMPT_VERSION,
} from "@/api/handlers/chat/thread-recap";
import { loadRecapMessageWindow } from "@/api/handlers/chat/thread-recap-window";
import { refusalBeforeStart } from "@/api/lib/ai-execution/action-place";
import {
  completionDepsOfRequest,
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerTextDeps,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import {
  readStoredResultRanOn,
  recordAIExecution,
} from "@/api/lib/ai-execution/execution-records";
import {
  aiWorkSettings,
  requireMemberAIAccess,
} from "@/api/lib/ai-execution/member-ai-access";
import { captureError } from "@/api/lib/analytics/capture";
import {
  ACCOUNT_ACCESS,
  admitFiniteAction,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { THREAD_STORED_CONTENT_SEND_MODE } from "@/api/lib/chat/thread-stored-content-send-mode";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

type CacheThreadRecapOptions = {
  tx: Transaction;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  compactionEpoch: number;
  lastMessageId: SafeId<"chatMessage">;
  recap: string;
};

/** An edit may settle while recap generation runs outside the transaction. */
export const cacheThreadRecapOnTx = async ({
  tx,
  threadId,
  userId,
  compactionEpoch,
  lastMessageId,
  recap,
}: CacheThreadRecapOptions) =>
  // audit: skip - derived recap cache maintenance; no user-authored state change
  await tx
    .update(chatThreads)
    .set({
      recapText: recap,
      recapMessageId: lastMessageId,
      recapPromptVersion: RECAP_PROMPT_VERSION,
      recapGeneratedAt: new Date(),
      updatedAt: sql`${chatThreads.updatedAt}`,
    })
    .where(
      and(
        eq(chatThreads.id, threadId),
        eq(chatThreads.userId, userId),
        eq(chatThreads.compactionEpoch, compactionEpoch),
      ),
    )
    .returning({ id: chatThreads.id });

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({ workspaceId: v.optional(resourceIdSchema("workspace")) }),
} satisfies HandlerConfig;

// A written recap says where it was written. No recap, or the marker standing
// in for withdrawn messages, was written by no model.
type ThreadRecapResult =
  | OwnedResult<{ recap: string }>
  | { recap: null; ranOn?: never; absence: ChatBackgroundAbsence }
  | { recap: string; withdrawn: true; ranOn?: never };

const noRecap = (absence: ChatBackgroundAbsence) =>
  Result.ok<ThreadRecapResult>({ recap: null, absence });

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createGetThreadRecap = (
  completionDeps: (
    safeDb: SafeDb,
  ) => CustomerCompletionDeps &
    Partial<Pick<CustomerTextDeps, "generateText">> = customerCompletionDeps,
) =>
  createSafeRootHandler(config, async function* (ctx) {
    const {
      getWorkspaceAccess,
      getOrgAISettings,
      params: { threadId },
      query: { workspaceId },
      safeDb,
      session,
      user,
    } = ctx;
    const {
      orgAIConfig,
      managedAIResidency,
      orgAIConfigStatus,
      promptCachingEnabled,
    } = aiWorkSettings(await getOrgAISettings());
    // The recap is a non-critical nicety: without one the response says why
    // rather than blocking the thread view.
    const access = await requireMemberAIAccess({
      organizationId: session.activeOrganizationId,
      orgAIConfigStatus,
      safeDb,
      userId: user.id,
    });
    if (Result.isError(access)) {
      return noRecap(barredAbsence(access.error));
    }

    const scope = yield* resolveChatScope({
      admitted: "active-or-archived",
      getWorkspaceAccess,
      workspaceId,
    });

    const thread = yield* Result.await(
      safeDb((tx) =>
        tx.query.chatThreads.findFirst({
          where: {
            id: { eq: threadId },
            userId: { eq: user.id },
          },
          columns: {
            compactionEpoch: true,
            workspaceId: true,
            recapText: true,
            recapMessageId: true,
            recapPromptVersion: true,
            usedAnonymization: true,
          },
        }),
      ),
    );

    if (!thread) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Chat thread not found",
        }),
      );
    }

    const persistedWorkspaceId = thread.workspaceId ?? null;
    yield* assertChatThreadScopeMatches({ persistedWorkspaceId, scope });

    if (thread.usedAnonymization) {
      return noRecap(NOT_FOR_THIS_CHAT);
    }

    const messageWindow = yield* Result.await(
      loadRecapMessageWindow({ safeDb, threadId, userId: user.id }),
    );
    if (messageWindow.sendMode === THREAD_STORED_CONTENT_SEND_MODE.anonymized) {
      return noRecap(NOT_FOR_THIS_CHAT);
    }

    if (messageWindow.withdrawnMarker !== null) {
      return Result.ok<ThreadRecapResult>({
        recap: messageWindow.withdrawnMarker,
        withdrawn: true,
      });
    }

    // Only recap a completed exchange the user is returning to after a
    // gap: the latest persisted turn must be an assistant message and
    // old enough to count as a revisit.
    const lastMessage = messageWindow.messages.at(-1);
    if (
      !lastMessage ||
      lastMessage.role !== "assistant" ||
      messageWindow.recentCount < RECAP_MIN_MESSAGE_COUNT ||
      !isThreadStaleForRecap(lastMessage.createdAt)
    ) {
      return noRecap(NOT_FOR_THIS_CHAT);
    }

    const recapMessages = messageWindow.messages.map((row) => {
      const message = chatMessageFromPersisted(row);
      return {
        role: message.role,
        parts: message.parts,
      };
    });

    // Cache hit: the stored recap already covers this exact message
    // tail and prompt version, so no model call is needed. It answers with
    // where it was written, as its record keeps it.
    if (
      thread.recapText &&
      thread.recapMessageId === lastMessage.id &&
      thread.recapPromptVersion === RECAP_PROMPT_VERSION
    ) {
      const cachedRecap = thread.recapText;
      const ranOn = yield* Result.await(
        safeDb(
          async (tx) =>
            await readStoredResultRanOn(tx, {
              organizationId: session.activeOrganizationId,
              subject: { type: "chat_thread", id: threadId },
              actionKind: "chat.thread-recap",
            }),
        ),
      );
      return Result.ok<ThreadRecapResult>({ recap: cachedRecap, ranOn });
    }

    const completion = completionDepsOfRequest(completionDeps)(safeDb);
    const refusal = await refusalBeforeStart(completion, {
      actionKind: "chat.thread-recap",
      userId: user.id,
      organizationId: session.activeOrganizationId,
      orgAIConfig,
      orgAIConfigStatus,
      storedChat: messageWindow.sendMode,
      dataClass: "customer",
      task: "short-text",
    });
    if (refusal !== null) {
      return noRecap(absenceOf(refusal));
    }

    // Only a cache miss spends a model call, so only a cache miss draws an
    // action; a refusal answers like any other admission refusal.
    const { recapOutcome } = yield* Result.await(
      Result.gen(() =>
        admitFiniteAction({
          actionKind: "chat.thread-recap",
          ctx,
          async *handler({ modelAdmission }) {
            const outcome = yield* Result.await(
              generateThreadRecapText({
                safeDb,
                admission: modelAdmission,
                completion,
                messages: recapMessages,
                organizationId: session.activeOrganizationId,
                orgAIConfig,
                orgAIConfigStatus,
                storedChat: messageWindow.sendMode,
                managedAIResidency,
                promptCachingEnabled,
                threadId,
                workspaceId: persistedWorkspaceId,
              }).then((result) => Result.ok(result)),
            );
            return Result.ok({ recapOutcome: outcome });
          },
        }),
      ),
    );

    if (recapOutcome.type !== "generated") {
      // Deliberately not cached: "empty" means either an empty
      // transcript (no model call was spent) or empty model output, and
      // "failed" is a transient generation failure we'd rather retry on
      // the next revisit than suppress. Successful recaps cache below, so
      // a thread only ever spends one model call per message tail in the
      // common case.
      return noRecap(
        recapOutcome.type === "failed"
          ? absenceOf(recapOutcome.error)
          : NOT_FOR_THIS_CHAT,
      );
    }
    const { recap, execution } = recapOutcome;

    // Cache best-effort: a write failure should not fail the read, so
    // the recap still reaches the user (it just regenerates next time).
    const persistResult = await safeDb(async (tx) => {
      const cached = await cacheThreadRecapOnTx({
        tx,
        threadId,
        userId: user.id,
        compactionEpoch: thread.compactionEpoch,
        lastMessageId: lastMessage.id,
        recap,
      });
      // The cached recap keeps where it was written.
      if (cached.length > 0) {
        await recordAIExecution(tx, {
          organizationId: session.activeOrganizationId,
          subject: {
            type: "chat_thread",
            id: threadId,
            workspaceId: persistedWorkspaceId,
          },
          record: execution,
        });
      }
    });
    if (Result.isError(persistResult)) {
      captureError(
        persistResult.error,
        handlerErrorContext("chat.getThreadRecap.persistResult_error", {
          threadId,
        }),
      );
    }

    return Result.ok<ThreadRecapResult>({ recap, ranOn: ranOnOf(execution) });
  });

export default createGetThreadRecap();
