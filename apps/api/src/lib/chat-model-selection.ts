import { panic } from "better-result";

/**
 * Per-thread chat-task model selection: encode/decode the
 * `"<provider>::<modelId>"` string stored in `chatThreads.chatModel`, and
 * validate a decoded selection against the org's currently configured
 * chat-task catalog.
 *
 * Mirrors `encodeModelSelection`/`decodeModelSelection` in
 * `apps/web/src/components/ai-config-role-models.logic.ts` (the org AI
 * config's model picker), but decodes server-side without importing
 * frontend code — `decodeChatModelSelection` is the API-side source of
 * truth for this encoding.
 *
 * The "chat" task never restricts by input modality (that only applies to
 * "pdf"; see `isBYOKModelRoleSupported` in `@stll/ai-catalog`), so every
 * offered `BYOK_MODEL_OPTIONS` entry for a configured provider, and every
 * validated deployment of a configured deployment provider, is a valid
 * chat-task selection.
 */
import {
  BYOK_MODEL_OPTIONS,
  getModelDefaultReasoningEffort,
  getModelDisplayMetadata,
  getModelReasoningEfforts,
  ORGANIZATION_AI_PROVIDERS,
  resolveCurrentBYOKModelId,
  TANSTACK_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type {
  BYOKProvider,
  ModelTask,
  OrganizationAIProvider,
  ReasoningEffort,
} from "@stll/ai-catalog";
import { classifyBenchmarkModelOptions } from "@stll/ai-catalog/benchmark-frontier";
import type {
  ClassifiedBenchmarkModelOption,
  ModelBenchmarkAvailability,
  ModelBenchmarkMeasurement,
} from "@stll/ai-catalog/benchmark-frontier";
import {
  getModelBenchmarkMeasurements,
  getModelUnratedReason,
  getTypicalCallCostUsd,
} from "@stll/ai-catalog/benchmarks";
import type { ModelUnratedReason } from "@stll/ai-catalog/benchmarks";
import {
  AZURE_FOUNDRY_FAMILIES,
  resolveDeploymentCapability,
} from "@stll/ai-catalog/deployment-capabilities";
import type { DeploymentModel } from "@stll/ai-catalog/deployment-capabilities";

import { resolveOrgAIModelForTask } from "@/api/lib/ai-config";
import type { OrgAIConfig, OrgAIProviderConfig } from "@/api/lib/ai-config";
import {
  azureFoundryConfigState,
  azureFoundryDeploymentModel,
} from "@/api/lib/azure-foundry";
import type { SafeId } from "@/api/lib/branded-types";
import {
  openAICompatibleConfigState,
  openAICompatibleDeploymentModel,
} from "@/api/lib/openai-compatible/config";
import { openAICompatibleNetworkPolicy } from "@/api/lib/openai-compatible/transport";
import {
  getActiveProvider,
  getTanStackTextModelInfoForTask,
  hasTanStackInstanceProvider,
  isAllowedOrgModelForTask,
  isModelSelectionAvailableForTask,
  providerDeploymentModel,
} from "@/api/lib/tanstack-ai-models";
import type { ManagedModelTier } from "@/api/lib/usage/managed-model-tier";

const CHAT_MODEL_TASK = "chat";

export type BYOKChatModelSelection = {
  provider: OrganizationAIProvider;
  modelId: string;
};

export type BYOKChatModelOption = BYOKChatModelSelection & {
  defaultReasoningEffort: ReasoningEffort | null;
  displayName: string;
  iconProvider: OrganizationAIProvider;
  reasoningEfforts: readonly ReasoningEffort[] | null;
  value: string;
};

/** A catalog model as a chat option, the only kind with benchmark rows. */
type CatalogChatModelOption = BYOKChatModelOption & {
  provider: BYOKProvider;
  iconProvider: BYOKProvider;
};

export type EffectiveChatModelSelection = {
  modelId: string | undefined;
  reasoningEffort: ReasoningEffort | undefined;
};

const isBYOKProviderValue = (value: string): value is OrganizationAIProvider =>
  ORGANIZATION_AI_PROVIDERS.some((provider) => provider === value);

export const encodeChatModelSelection = ({
  provider,
  modelId,
}: BYOKChatModelSelection): string => `${provider}::${modelId}`;

/**
 * Strict decode for the persisted thread-level override. Unlike the
 * dev-only `decodeModelOverride` in `tanstack-ai-models.ts` (which treats
 * an unrecognized provider prefix as a bare model id for the local dev
 * sidebar), this column only ever stores the full encoded form written by
 * `GET /chat/model-options` — an unrecognized or malformed value is
 * invalid, never a fallback bare model id.
 */
export const decodeChatModelSelection = (
  value: string,
): BYOKChatModelSelection | null => {
  const [providerRaw, ...modelParts] = value.split("::");
  const modelId = modelParts.join("::");
  if (!providerRaw || !modelId || !isBYOKProviderValue(providerRaw)) {
    return null;
  }
  return { provider: providerRaw, modelId };
};

/**
 * A stored thread selection as it runs today: a retired catalog model reads
 * as its successor (`RETIRED_BYOK_MODEL_SUCCESSORS`). Anything else, a
 * malformed value included, is returned unchanged for the caller to validate.
 */
export const currentChatModelSelectionValue = (value: string): string => {
  const decoded = decodeChatModelSelection(value);
  if (decoded === null) {
    return value;
  }
  const modelId = resolveCurrentBYOKModelId(decoded);
  return modelId === decoded.modelId
    ? value
    : encodeChatModelSelection({ provider: decoded.provider, modelId });
};

/**
 * A thread's stored pick as clients read it back: a retired catalog model
 * reads as its successor, and an effort that successor does not take reads as
 * none, matching what `resolveEffectiveChatModelSelection` sends.
 */
export const currentThreadModelSelection = ({
  chatModel,
  chatReasoningEffort,
}: {
  chatModel: string | null;
  chatReasoningEffort: ReasoningEffort | null;
}): { model: string | null; reasoningEffort: ReasoningEffort | null } => {
  if (chatModel === null) {
    return { model: null, reasoningEffort: chatReasoningEffort };
  }
  const model = currentChatModelSelectionValue(chatModel);
  const decoded = decodeChatModelSelection(model);
  if (model === chatModel || chatReasoningEffort === null || decoded === null) {
    return { model, reasoningEffort: chatReasoningEffort };
  }
  const efforts = getModelReasoningEfforts(decoded.modelId);
  return {
    model,
    reasoningEffort:
      efforts?.includes(chatReasoningEffort) === true
        ? chatReasoningEffort
        : null,
  };
};

/**
 * Whether a decoded selection is currently usable for the chat task: the
 * model must still be offered in the catalog, and the provider must be
 * configured for this org (or, absent an org BYOK config, be the
 * deployment's single active instance provider).
 */
export const isChatModelSelectionAvailable = ({
  provider,
  modelId,
  orgAIConfig,
}: BYOKChatModelSelection & { orgAIConfig: OrgAIConfig | null }): boolean =>
  isModelSelectionAvailableForTask({
    dataClass: "customer",
    provider,
    modelId,
    orgAIConfig,
    task: CHAT_MODEL_TASK,
  });

/**
 * The efforts a deployment's chat option offers: an Azure deployment's
 * underlying catalog model's, when its family reads reasoning effort per
 * model and stella knows that model (`AZURE_FOUNDRY_FAMILIES`), else none.
 */
const deploymentReasoningEfforts = (
  deployment: DeploymentModel,
): readonly ReasoningEffort[] | null =>
  deployment.provider === "azure_foundry" &&
  deployment.catalogModelId !== undefined &&
  resolveDeploymentCapability(deployment, "reasoning-effort") === "supported"
    ? getChatModelReasoningEfforts({
        provider: AZURE_FOUNDRY_FAMILIES[deployment.family].catalogProvider,
        modelId: deployment.catalogModelId,
      })
    : null;

/**
 * A deployment as a chat option: the organization named it, so its name is
 * the label, and its efforts are its underlying model's when known.
 */
const deploymentChatModelOption = ({
  provider,
  name,
  deployment,
}: {
  provider: OrganizationAIProvider;
  name: string;
  deployment: DeploymentModel;
}): BYOKChatModelOption => ({
  defaultReasoningEffort: null,
  provider,
  modelId: name,
  displayName: name,
  iconProvider: provider,
  reasoningEfforts: deploymentReasoningEfforts(deployment),
  value: encodeChatModelSelection({ provider, modelId: name }),
});

const chatModelOption = (
  provider: BYOKProvider,
  modelId: string,
): CatalogChatModelOption => {
  const metadata = getModelDisplayMetadata(modelId);
  if (metadata === null) {
    return panic(`Missing display metadata for offered model "${modelId}"`);
  }
  return {
    defaultReasoningEffort:
      provider === "openrouter"
        ? getModelDefaultReasoningEffort(modelId)
        : null,
    provider,
    modelId,
    displayName: metadata.displayName,
    iconProvider: metadata.iconProvider,
    reasoningEfforts: getChatModelReasoningEfforts({ provider, modelId }),
    value: encodeChatModelSelection({ provider, modelId }),
  };
};

const chatModelOptionsForProvider = (
  provider: BYOKProvider,
): CatalogChatModelOption[] =>
  BYOK_MODEL_OPTIONS[provider].map((modelId) =>
    chatModelOption(provider, modelId),
  );

/** The validated deployments of a configured deployment provider. */
const deploymentChatModelOptions = (
  providerConfig: OrgAIProviderConfig,
): BYOKChatModelOption[] => {
  switch (providerConfig.provider) {
    case "azure_foundry": {
      const state = azureFoundryConfigState(providerConfig);
      return state.status === "validated"
        ? state.deployments.map((deployment) =>
            deploymentChatModelOption({
              provider: providerConfig.provider,
              name: deployment.name,
              deployment: azureFoundryDeploymentModel(deployment),
            }),
          )
        : [];
    }
    case "openai_compatible": {
      const state = openAICompatibleConfigState(
        providerConfig,
        openAICompatibleNetworkPolicy(),
      );
      return state.status === "validated"
        ? state.models.map((model) =>
            deploymentChatModelOption({
              provider: providerConfig.provider,
              name: model.id,
              deployment: openAICompatibleDeploymentModel(model),
            }),
          )
        : [];
    }
    case "google":
    case "openrouter":
    case "openai":
    case "anthropic":
    case "bedrock":
    case "mistral":
    case "huggingface":
      return [];
    default:
      providerConfig satisfies never;
      return panic("Unhandled AI provider configuration");
  }
};

const CHAT_REASONING_EFFORT_EXPOSURE = {
  google: "exposed",
  anthropic: "exposed",
  openai: "exposed",
  openrouter: "exposed",
  bedrock: "hidden",
  mistral: "hidden",
} as const satisfies Record<BYOKProvider, "exposed" | "hidden">;

/** Effort values the active Stella adapter can actually forward. */
export const getChatModelReasoningEfforts = ({
  provider,
  modelId,
}: {
  provider: BYOKProvider;
  modelId: string;
}): readonly ReasoningEffort[] | null =>
  CHAT_REASONING_EFFORT_EXPOSURE[provider] === "exposed"
    ? getModelReasoningEfforts(modelId)
    : null;

/** The validated deployment a selection names, if it names one. */
const selectedDeployment = ({
  provider,
  modelId,
  orgAIConfig,
}: BYOKChatModelSelection & {
  orgAIConfig: OrgAIConfig | null;
}): DeploymentModel | undefined => {
  const providerConfig = orgAIConfig?.providers.find(
    (candidate) => candidate.provider === provider,
  );
  return providerConfig === undefined
    ? undefined
    : providerDeploymentModel(providerConfig, modelId);
};

export const isChatModelReasoningEffortAvailable = ({
  orgAIConfig,
  reasoningEffort,
  ...selection
}: BYOKChatModelSelection & {
  orgAIConfig: OrgAIConfig | null;
  reasoningEffort: ReasoningEffort;
}): boolean => {
  const deployment = selectedDeployment({ ...selection, orgAIConfig });
  return (
    selectionReasoningEfforts({ deployment, selection })?.includes(
      reasoningEffort,
    ) ?? false
  );
};

/** The efforts a selection offers: its deployment's, else its catalog model's. */
const selectionReasoningEfforts = ({
  deployment,
  selection: { provider, modelId },
}: {
  deployment: DeploymentModel | undefined;
  selection: BYOKChatModelSelection;
}): readonly ReasoningEffort[] | null => {
  if (deployment !== undefined) {
    return deploymentReasoningEfforts(deployment);
  }
  return isCatalogChatProvider(provider)
    ? getChatModelReasoningEfforts({ provider, modelId })
    : null;
};

const isCatalogChatProvider = (value: string): value is BYOKProvider =>
  Object.hasOwn(BYOK_MODEL_OPTIONS, value);

const configuredChatProviders = (
  orgAIConfig: OrgAIConfig | null,
): BYOKProvider[] => {
  if (orgAIConfig) {
    const providers: BYOKProvider[] = [];
    for (const providerConfig of orgAIConfig.providers) {
      if (isCatalogChatProvider(providerConfig.provider)) {
        providers.push(providerConfig.provider);
      }
    }
    return providers;
  }
  if (!hasTanStackInstanceProvider()) {
    return [];
  }
  const activeProvider = getActiveProvider();
  return isCatalogChatProvider(activeProvider) ? [activeProvider] : [];
};

const hasResolvableModelForTask = ({
  orgAIConfig,
  task,
}: {
  orgAIConfig: OrgAIConfig | null;
  task: ModelTask;
}): boolean => {
  if (!orgAIConfig) {
    return hasTanStackInstanceProvider();
  }

  const selection = resolveOrgAIModelForTask(orgAIConfig, task);
  if (selection === null) {
    return false;
  }
  const providerConfig = orgAIConfig.providers.find(
    ({ provider }) => provider === selection.provider,
  );
  return (
    providerConfig !== undefined &&
    isAllowedOrgModelForTask({
      providerConfig,
      modelId: selection.modelId,
      task,
    })
  );
};

/**
 * Chat-task model options across every provider currently configured for
 * the org (or the single instance provider when no org BYOK config
 * exists). Member-readable: only model identifiers, never key material.
 */
export const getConfiguredChatModelOptions = (
  orgAIConfig: OrgAIConfig | null,
): BYOKChatModelOption[] => [
  ...configuredChatProviders(orgAIConfig).flatMap(chatModelOptionsForProvider),
  ...(orgAIConfig === null
    ? []
    : orgAIConfig.providers.flatMap(deploymentChatModelOptions)),
];

type BenchmarkRouteOption = CatalogChatModelOption & {
  availability: ModelBenchmarkAvailability;
  costPerTypicalCallUsd: number | null;
  measurements: ModelBenchmarkMeasurement[];
  /** Why the catalog has no exact Arena row for this model; `null` if it has one. */
  unratedReason: ModelUnratedReason | null;
};

export type ChatModelBenchmarkOption =
  ClassifiedBenchmarkModelOption<BenchmarkRouteOption>;

/**
 * Every offered chat route with its cost and quality trade-off, classified
 * once over the whole catalog so clients receive only the verdicts. Routes
 * whose provider is not configured stay listed with `provider_unconfigured`
 * so the comparison shows what configuring a provider would unlock; the
 * picker re-derives its own frontier over the available routes. Only efforts
 * the route can actually be sent with are kept.
 */
export const getChatModelBenchmarkOptions = (
  orgAIConfig: OrgAIConfig | null,
): ChatModelBenchmarkOption[] => {
  const configuredProviders = new Set(configuredChatProviders(orgAIConfig));
  const routes: BenchmarkRouteOption[] = [];
  for (const provider of TANSTACK_AI_PROVIDERS) {
    const availability = configuredProviders.has(provider)
      ? "available"
      : "provider_unconfigured";
    for (const modelId of BYOK_MODEL_OPTIONS[provider]) {
      const option = chatModelOption(provider, modelId);
      const benchmark = {
        availability,
        costPerTypicalCallUsd: getTypicalCallCostUsd(modelId),
        measurements: getModelBenchmarkMeasurements(modelId).filter(
          ({ reasoningEffort }) =>
            reasoningEffort === null ||
            (option.reasoningEfforts?.includes(reasoningEffort) ?? false),
        ),
        unratedReason: getModelUnratedReason(modelId),
      } satisfies Omit<BenchmarkRouteOption, keyof CatalogChatModelOption>;
      routes.push({ ...option, ...benchmark });
    }
  }
  return classifyBenchmarkModelOptions(routes);
};

/**
 * The encoded selection a send would use absent a thread override, or
 * `null` when the chat task has no usable configured provider or model.
 * Unexpected resolver failures propagate to the handler boundary.
 */
export const getDefaultChatModelValue = ({
  orgAIConfig,
  organizationId,
  modelTier,
}: {
  orgAIConfig: OrgAIConfig | null;
  organizationId: SafeId<"organization"> | null;
  modelTier: ManagedModelTier;
}): string | null => {
  if (!hasResolvableModelForTask({ orgAIConfig, task: CHAT_MODEL_TASK })) {
    return null;
  }

  const info = getTanStackTextModelInfoForTask(CHAT_MODEL_TASK, orgAIConfig, {
    dataClass: "customer",
    organizationId,
    modelTier,
  });
  return encodeChatModelSelection({
    provider: info.provider,
    modelId: info.modelId,
  });
};

/**
 * Resolves the effective chat model override for a turn: the dev
 * override (local-only, already validated by
 * `validateTanStackDevModelOverride`) always wins; otherwise a valid
 * thread-level override is used; otherwise `undefined` so callers fall
 * through to the org's chat-task default. A retired model runs on its
 * successor, returned re-encoded. A stale thread override (provider key
 * removed, model dropped from the catalog without a successor) is silently
 * dropped here rather than failing the send.
 */
export const resolveEffectiveChatModelId = ({
  devModelId,
  threadChatModel,
  orgAIConfig,
}: {
  devModelId: string | undefined;
  threadChatModel: string | null;
  orgAIConfig: OrgAIConfig | null;
}): string | undefined => {
  if (devModelId) {
    return devModelId;
  }
  if (!threadChatModel) {
    return undefined;
  }
  const current = currentChatModelSelectionValue(threadChatModel);
  const decoded = decodeChatModelSelection(current);
  if (!decoded || !isChatModelSelectionAvailable({ ...decoded, orgAIConfig })) {
    return undefined;
  }
  return current;
};

/**
 * Resolve the complete per-turn manual selection. A stale effort degrades to
 * Stella's adapter default; a stale model degrades to Auto.
 */
export const resolveEffectiveChatModelSelection = ({
  devModelId,
  threadChatModel,
  threadReasoningEffort,
  orgAIConfig,
}: {
  devModelId: string | undefined;
  threadChatModel: string | null;
  threadReasoningEffort: ReasoningEffort | null;
  orgAIConfig: OrgAIConfig | null;
}): EffectiveChatModelSelection => {
  const modelId = resolveEffectiveChatModelId({
    devModelId,
    threadChatModel,
    orgAIConfig,
  });
  if (devModelId || modelId === undefined || threadReasoningEffort === null) {
    return { modelId, reasoningEffort: undefined };
  }
  const decoded = decodeChatModelSelection(modelId);
  const reasoningEffort =
    decoded &&
    isChatModelReasoningEffortAvailable({
      ...decoded,
      orgAIConfig,
      reasoningEffort: threadReasoningEffort,
    })
      ? threadReasoningEffort
      : undefined;
  return { modelId, reasoningEffort };
};
