import { Result } from "better-result";

import type { ReasoningEffort } from "@stll/ai-catalog";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { UsageEventLane } from "@/api/db/schema";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
} from "@/api/handlers/chat/chat-schema";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { authorizeHandlerUsage } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resolveEffectiveChatModelSelection } from "@/api/lib/chat-model-selection";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { UsageLaneDecision } from "@/api/lib/usage/lane-routing";

/** The chat model a thread stores for its turns on stella's models. */
export type ChatThreadModelSelection = {
  chatModel: string | null;
  chatReasoningEffort: ReasoningEffort | null;
};

/** The model a cloud turn asks for, and the budget lane it settles against. */
export type CloudTurnModel = {
  /**
   * The dev-only override, or the thread's validated selection. Undefined
   * falls through to the organization's or the instance's chat default.
   */
  modelId: string | undefined;
  /** Explicit effort for a validated manual model selection. */
  reasoningEffort: ReasoningEffort | undefined;
  usageLane: UsageEventLane;
};

type ResolveCloudTurnModelOptions = {
  devModelId: string | undefined;
  orgAIConfig: OrgAIConfig | null;
  organizationId: SafeId<"organization">;
  runMode: ChatRunMode | undefined;
  safeDb: SafeDb;
  thread: ChatThreadModelSelection;
  /** The lane the turn's preflight admitted. */
  usageLane: UsageLaneDecision;
  userId: SafeId<"user">;
};

/**
 * The thread's stored chat model wins over the organization or instance
 * default, and the dev-only override over everything. The stored selection is
 * validated again here, not only when it was written, so a removed provider
 * key or a dropped catalog model falls back to the default instead of failing
 * the send.
 *
 * Inside the included budget any selection stands. When the preflight resolved
 * the reduced-cost lane, an unselected turn is served on the lane's own model.
 * Two cases instead fall through to the pool, which must be able to cover
 * them (the same 402 a pool-only organization would see): an explicit model
 * selection, and an agent-mode send, whose machine work never settles an
 * interactive budget.
 */
export const resolveCloudTurnModel = async ({
  devModelId,
  orgAIConfig,
  organizationId,
  runMode,
  safeDb,
  thread,
  usageLane,
  userId,
}: ResolveCloudTurnModelOptions): Promise<
  Result<CloudTurnModel, HandlerError>
> => {
  const selected = resolveEffectiveChatModelSelection({
    devModelId,
    threadChatModel: thread.chatModel,
    threadReasoningEffort: thread.chatReasoningEffort,
    orgAIConfig,
  });
  const explicitSelectionNeedsPool =
    usageLane.lane === "fallback" &&
    selected.modelId !== undefined &&
    selected.modelId !== usageLane.forcedModelSelection;
  const agentModeNeedsPool =
    runMode === CHAT_RUN_MODE.agent && usageLane.lane !== "pool";
  if (!explicitSelectionNeedsPool && !agentModeNeedsPool) {
    return Result.ok(
      usageLane.lane === "fallback"
        ? {
            modelId: usageLane.forcedModelSelection,
            reasoningEffort: undefined,
            usageLane: usageLane.lane,
          }
        : { ...selected, usageLane: usageLane.lane },
    );
  }

  const poolCheck = await authorizeHandlerUsage({
    metering: { actionType: "chat" },
    organizationId,
    orgAIConfig,
    workspaceId: null,
    userId,
    safeDb,
  });
  return Result.isError(poolCheck)
    ? Result.err(poolCheck.error)
    : Result.ok(
        await poolCheck.value.execute(
          async () =>
            await Promise.resolve<CloudTurnModel>({
              ...selected,
              usageLane: "pool",
            }),
        ),
      );
};
