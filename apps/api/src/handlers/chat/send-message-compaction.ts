import { panic, Result } from "better-result";

import type { ChatSendRequest } from "@stll/api-contract/chat";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { UsageEventLane } from "@/api/db/schema";
import { CHAT_RUN_MODE } from "@/api/handlers/chat/chat-schema";
import {
  chatThreadNeedsCompaction,
  compactChatMessagesForModel,
  historyWithoutSummary,
  omitSummarizedAttachments,
} from "@/api/handlers/chat/compaction";
import type { CompactedHistory } from "@/api/handlers/chat/compaction";
import {
  applyChatCompactionCheckpoint,
  readLatestChatCompaction,
} from "@/api/handlers/chat/persistent-compaction";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import {
  type ChatSideModels,
  type ChatTurnPlace,
  recordSkippedSideWork,
} from "@/api/handlers/chat/turn-place";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { captureError } from "@/api/lib/analytics/capture";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { resolveChatCompactionBudget } from "@/api/lib/chat/compaction-budget";
import { markChatThreadCompactionDue } from "@/api/lib/chat/thread-compaction";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import type { ManagedModelTier } from "@/api/lib/usage/managed-model-tier";

type ChatCompactionModelProps = {
  /** Effective chat model override for this turn; see `resolveEffectiveChatModelSelection`. */
  chatModelOverride: string | undefined;
  organizationId: SafeId<"organization">;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
};

type CompactMessagesForContextProps = ChatCompactionModelProps & {
  abortSignal: AbortSignal;
  /** The turn's admission: compaction is a step of the turn. */
  admission: ModelDispatchAdmission;
  boundary: ChatThirdPartyBoundary;
  messages: ChatMessage[];
  safeDb: SafeDb;
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  threadId: SafeId<"chatThread">;
  /** Budget lane of the turn this compaction serves. */
  usageLane: UsageEventLane;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

type SelectMessagesForContextInputProps = {
  caseLawDb?: Parameters<typeof readLatestChatCompaction>[0]["caseLawDb"];
  messages: ChatMessage[];
  safeDb: SafeDb;
  skipCheckpoint: boolean;
  threadId: SafeId<"chatThread">;
};

export const selectMessagesForContextInput = async ({
  messages,
  safeDb,
  caseLawDb,
  skipCheckpoint,
  threadId,
}: SelectMessagesForContextInputProps): Promise<ChatMessage[]> => {
  if (skipCheckpoint) {
    return messages;
  }

  const checkpointResult = await readLatestChatCompaction({
    caseLawDb,
    safeDb,
    threadId,
  });
  if (Result.isError(checkpointResult)) {
    captureError(
      checkpointResult.error,
      handlerErrorContext(
        "chat.selectMessagesForContextInput.checkpointResult_error",
        {
          threadId,
          feature: "chat.compaction_checkpoint_read",
        },
      ),
    );
    return messages;
  }

  if (checkpointResult.value === null) {
    return messages;
  }

  return applyChatCompactionCheckpoint({
    checkpoint: checkpointResult.value,
    messages,
  });
};

export const compactMessagesForContext = async ({
  abortSignal,
  boundary,
  chatModelOverride,
  messages,
  organizationId,
  admission,
  orgAIConfig,
  managedAIResidency,
  safeDb,
  tenantWorkspaceIds,
  threadId,
  usageLane,
  userId,
  workspaceId,
}: CompactMessagesForContextProps): Promise<CompactedHistory<ChatMessage>> => {
  const aiAnalytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    usageMetering: {
      actionType: "chat",
      // Pre-stream compaction is part of the same interactive turn,
      // so it settles against the turn's resolved lane.
      lane: usageLane,
      organizationId,
      safeDb,
      serviceTier: "standard",
      userId,
      workspaceId,
    },
    feature: "chat.context_compaction",
    modelTask: "chat",
    orgAIConfig,
    modelTier: admission.modelTier,
    properties: {
      organization_id: organizationId,
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    },
    sessionId: threadId,
    traceId: Bun.randomUUIDv7(),
  });

  const { triggerTokens, preserveTokens } = resolveChatCompactionBudget({
    chatModelOverride,
    orgAIConfig,
    organizationId,
    modelTier: admission.modelTier,
  });

  return await compactChatMessagesForModel({
    abortSignal,
    aiAnalytics,
    boundary,
    messages,
    modelId: chatModelOverride,
    tenantWorkspaceIds,
    onSummaryError: (error) => {
      captureError(
        error,
        handlerErrorContext("chat.compactMessagesForContext", {
          threadId,
          feature: "chat.compaction",
        }),
      );
    },
    organizationId,
    admission,
    orgAIConfig,
    managedAIResidency,
    preserveTokens,
    triggerTokens,
  });
};

type HistoryForStepCompactionProps = Omit<
  ChatCompactionModelProps,
  "managedAIResidency"
> & {
  admission: ModelDispatchAdmission;
  messages: ChatMessage[];
};

/** The history of a turn that compacts at its model steps, not before them. */
export const historyForStepCompaction = ({
  admission,
  chatModelOverride,
  messages,
  organizationId,
  orgAIConfig,
}: HistoryForStepCompactionProps): CompactedHistory<ChatMessage> => ({
  messages: omitSummarizedAttachments({
    messages,
    ...resolveChatCompactionBudget({
      chatModelOverride,
      orgAIConfig,
      organizationId,
      modelTier: admission.modelTier,
    }),
  }),
  notice: null,
});

type HistoryForResponseOptions = {
  compact: typeof compactMessagesForContext;
  input: Omit<
    CompactMessagesForContextProps,
    "chatModelOverride" | "managedAIResidency" | "orgAIConfig" | "usageLane"
  >;
  place: ChatTurnPlace;
  body: Pick<ChatSendRequest, "consult" | "runMode">;
};

/**
 * The history the response starts from.
 *
 * A harness and a consult's participants read the history as the send hands it
 * over, and an anonymized turn masks all of it, so these turns compact it
 * before the response starts. Every other turn brings it within budget at its
 * own model steps, the first included, inside the open response, where a
 * summary has the time it needs. A turn on a computer that no model of
 * stella's may summarize for keeps the newest history that fits.
 */
export const historyForResponse = async ({
  body,
  compact,
  input,
  place,
}: HistoryForResponseOptions): Promise<CompactedHistory<ChatMessage>> => {
  switch (place.type) {
    case "cloud": {
      const { managedAIResidency, orgAIConfig } = place.models;
      const turn = {
        ...input,
        chatModelOverride: place.modelId,
        managedAIResidency,
        orgAIConfig,
        usageLane: place.usageLane,
      };
      return body.runMode === CHAT_RUN_MODE.agent ||
        body.consult !== undefined ||
        input.boundary.type !== "raw"
        ? await compact(turn)
        : historyForStepCompaction(turn);
    }
    case "computer":
    case "local_consult": {
      const { sideModels } = place;
      if (sideModels.type === "available") {
        const { managedAIResidency, orgAIConfig } = sideModels.models;
        return await compact({
          ...input,
          chatModelOverride: sideModels.modelId,
          managedAIResidency,
          orgAIConfig,
          usageLane: "pool",
        });
      }
      const history = historyWithoutSummary(input);
      if (history.notice !== null) {
        recordSkippedSideWork({
          reason: sideModels.reason,
          threadId: input.threadId,
          work: "history-summary",
        });
      }
      return history;
    }
    default:
      place satisfies never;
      return panic("Unhandled chat turn place");
  }
};

type MarkChatCompactionDueProps = {
  messages: ChatMessage[];
  /** The turn's managed model tier, so the trigger matches its model. */
  modelTier: ManagedModelTier;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  /** The models the thread's compaction would run on. */
  sideModels: ChatSideModels;
  threadId: SafeId<"chatThread">;
};

/**
 * Put the thread on the compaction queue when its window crosses the trigger.
 *
 * The whole of compaction's cost — reading the delta and calling the
 * summarizer — belongs to the scheduler task that drains this queue. All the
 * send path contributes is the token estimate it already has in memory and one
 * indexed update, so a send never waits on a checkpoint and never has to
 * survive one.
 *
 * The mark is idempotent and re-derived on every send, which is what makes it
 * self-healing: if this update is lost, the next send over the trigger stamps
 * the thread again. A thread no model may summarize is not queued: the
 * summarizer would only fail on it until a send may mark it again.
 */
export const markChatCompactionDue = async ({
  messages,
  modelTier,
  organizationId,
  safeDb,
  sideModels,
  threadId,
}: MarkChatCompactionDueProps): Promise<void> => {
  if (sideModels.type === "unavailable") {
    if (chatThreadNeedsCompaction({ messages })) {
      recordSkippedSideWork({
        reason: sideModels.reason,
        threadId,
        work: "compaction-mark",
      });
    }
    return;
  }
  const { triggerTokens } = resolveChatCompactionBudget({
    chatModelOverride: sideModels.modelId,
    orgAIConfig: sideModels.models.orgAIConfig,
    organizationId,
    modelTier,
  });

  if (!chatThreadNeedsCompaction({ messages, triggerTokens })) {
    return;
  }

  const marked = await safeDb(
    async (tx) => await markChatThreadCompactionDue({ threadId, tx }),
  );
  if (Result.isError(marked)) {
    captureError(
      marked.error,
      handlerErrorContext("chat.markChatCompactionDue.marked_error", {
        threadId,
        feature: "chat.compaction_enqueue",
      }),
    );
  }
};
