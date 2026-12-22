import { getContextWindowTokens } from "@stll/ai-catalog";
/**
 * Per-thread compaction budget: resolves the chat model the next send would
 * use, maps it through the catalog's documented context window, and derives
 * the compaction trigger plus the proportionally-scaled preserved tail. A
 * run's steps take the same budget from the model that serves them.
 *
 * Kept out of the chat slice so the background compactor resolves a thread's
 * budget the same way its sends do. Used by the send path (to gate
 * checkpointing), the read path (to size the context meter), and the compactor,
 * so a thread's meter denominator matches the trigger its next send applies.
 */
import { minOf } from "@stll/collections";

import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { SafeId } from "@/api/lib/branded-types";
import { decodeChatModelSelection } from "@/api/lib/chat-model-selection";
import {
  resolveCompactionTriggerTokens,
  resolvePreserveTokensForTrigger,
} from "@/api/lib/chat/compaction-tokens";
import {
  getTanStackTextModelInfoForTask,
  modelContextWindowTokens,
} from "@/api/lib/tanstack-ai-models";
import type { TanStackTextProvider } from "@/api/lib/tanstack-ai-models";
import {
  MANAGED_MODEL_TIER,
  type ManagedModelTier,
} from "@/api/lib/usage/managed-model-tier";

export type ChatCompactionBudget = {
  triggerTokens: number;
  preserveTokens: number;
};

type ResolveChatCompactionBudgetOptions = {
  /**
   * Effective chat model override for this turn/read — the dev override
   * (`body.devModelId`) or a validated thread-level selection, already
   * resolved by `resolveEffectiveChatModelId`. Absent when neither applies
   * (org/instance chat-role default).
   */
  chatModelOverride?: string | undefined;
  orgAIConfig: OrgAIConfig | null;
  organizationId: SafeId<"organization">;
  modelTier: ManagedModelTier;
};

const budgetForWindow = (
  contextWindowTokens: number | undefined,
): ChatCompactionBudget => {
  const triggerTokens = resolveCompactionTriggerTokens(contextWindowTokens);
  return {
    triggerTokens,
    preserveTokens: resolvePreserveTokensForTrigger(triggerTokens),
  };
};

type RunCompactionBudgetOptions = {
  /** Every model that reads the history: the one serving the run, and the one
   *  that summarizes it. The smallest window sets the budget. */
  models: readonly [RunModel, ...RunModel[]];
  orgAIConfig: OrgAIConfig | null;
  /** The estimated size of the system prompt and tools. */
  promptTokens: number;
};

type RunModel = { modelId: string; provider: TanStackTextProvider };

/**
 * The budget of a run whose models and prompt are known. The trigger weighs
 * messages alone, so the history shares what the system prompt and tools
 * leave of the window.
 */
export const compactionBudgetForRun = ({
  models,
  orgAIConfig,
  promptTokens,
}: RunCompactionBudgetOptions): ChatCompactionBudget =>
  budgetForWindow(
    minOf(
      models.map(({ modelId, provider }) =>
        modelContextWindowTokens({ provider, modelId, orgConfig: orgAIConfig }),
      ),
    ) - promptTokens,
  );

/**
 * Trigger + preserve budget for a thread, keyed off the resolved chat model's
 * context window. Never throws: an unconfigured/unsupported chat model degrades
 * to the historical default trigger so compaction and the meter keep working.
 */
export const resolveChatCompactionBudget = (
  options: ResolveChatCompactionBudgetOptions,
): ChatCompactionBudget =>
  budgetForWindow(resolveChatContextWindowTokens(options));

const resolveChatContextWindowTokens = (
  options: ResolveChatCompactionBudgetOptions,
): number | undefined => {
  const model = resolveChatModel(options);
  if (model === undefined) {
    return undefined;
  }
  // A deployment's window is its underlying model's, never its name's.
  return model.provider === undefined
    ? getContextWindowTokens(model.modelId)
    : modelContextWindowTokens({
        provider: model.provider,
        modelId: model.modelId,
        orgConfig: options.orgAIConfig,
      });
};

type ChatModel = {
  /** Absent for an override that names no provider. */
  provider: TanStackTextProvider | undefined;
  modelId: string;
};

const resolveChatModel = ({
  chatModelOverride,
  orgAIConfig,
  organizationId,
  modelTier,
}: ResolveChatCompactionBudgetOptions): ChatModel | undefined => {
  // On the managed fast tier a selection is served by the short-text model (see
  // `getTanStackTextModelById`), so the budget follows the role default.
  const servesSelection =
    orgAIConfig !== null || modelTier === MANAGED_MODEL_TIER.standard;
  if (chatModelOverride && servesSelection) {
    return (
      decodeChatModelSelection(chatModelOverride) ?? {
        provider: undefined,
        modelId: chatModelOverride,
      }
    );
  }

  try {
    const { provider, modelId } = getTanStackTextModelInfoForTask(
      "chat",
      orgAIConfig,
      {
        dataClass: "customer",
        organizationId,
        modelTier,
      },
    );
    return { provider, modelId };
  } catch {
    // Boundary: `getTanStackTextModelInfoForTask` throws for an
    // unconfigured/role-unsupported chat model (e.g. BYOK not set up). Budget
    // resolution is best-effort — fall back to the default trigger via an
    // undefined window rather than failing the send or the meter.
    return undefined;
  }
};
