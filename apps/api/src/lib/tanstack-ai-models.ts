import type {
  BetaOutputConfig,
  BetaThinkingConfigParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { ThinkingConfig } from "@google/genai";
import { HarmBlockThreshold, HarmCategory } from "@google/genai";
import { FetchHttpHandler } from "@smithy/fetch-http-handler";
import { createModel, EventType, extendAdapter } from "@tanstack/ai";
import type {
  AdapterYieldChunk,
  AnyTextAdapter,
  ContentPart,
  MidConversationChannels,
  ModelMessage,
  ModelReasoning,
  ReasoningRequest,
  TextOptions,
} from "@tanstack/ai";
import { AnthropicTextAdapter } from "@tanstack/ai-anthropic";
import type {
  AnthropicTextConfig,
  AnthropicTextProviderOptions,
  createAnthropicChat,
} from "@tanstack/ai-anthropic";
import { BedrockConverseTextAdapter } from "@tanstack/ai-bedrock";
import type {
  BedrockConverseProviderOptions,
  ResolvedBedrockAuth,
} from "@tanstack/ai-bedrock";
import { GeminiTextAdapter } from "@tanstack/ai-gemini";
import type {
  createGeminiChat,
  GeminiTextConfig,
  GeminiTextProviderOptions,
} from "@tanstack/ai-gemini";
import { createMistralText } from "@tanstack/ai-mistral";
import type { MistralTextProviderOptions } from "@tanstack/ai-mistral";
import { createAzureOpenaiText, OpenAITextAdapter } from "@tanstack/ai-openai";
import type {
  createOpenaiChat,
  OpenAITextConfig,
  OpenAITextProviderOptions,
} from "@tanstack/ai-openai";
import { openaiCompatibleText } from "@tanstack/ai-openai/compatible";
import type { OpenRouterTextModelOptions } from "@tanstack/ai-openrouter";
import { resolveReasoning } from "@tanstack/ai/adapter-internals";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  AI_PROVIDERS,
  BYOK_MODEL_OPTIONS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  getAdapterReasoning,
  getCombinedToolsAndSchema,
  getContextWindowTokens,
  getModelImageInputCapability,
  getModelRate,
  getModelReasoningCapabilities,
  getOpenAIMidConversationChannels,
  getOutputTokenLimit,
  isAIProviderWithoutRuntime,
  isBYOKModelRoleSupported,
  isBYOKProviderRoleSupported,
  isChatPdfAttachmentModelSupported,
  isTanStackDeploymentAIProvider,
  MODEL_TASK_OVERRIDE_GROUP,
  resolveCurrentBYOKModelId,
  resolveDefaultModel,
  resolveReasoningEffort,
  shouldEmitTemperature,
  supportsStreamingToolUse,
  TANSTACK_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type {
  AdapterReasoning,
  AIProvider,
  AIProviderWithoutRuntime,
  BYOKProvider,
  ImageInputCapability,
  ModelOverrideGroup,
  ModelTask,
  ReasoningEffort,
  ResolvedReasoningEffort,
  TanStackAIProvider,
} from "@stll/ai-catalog";
import {
  AZURE_FOUNDRY_FAMILIES,
  deploymentServesRole,
  deploymentWireProvider,
  resolveDeploymentCapability,
} from "@stll/ai-catalog/deployment-capabilities";
import type {
  AzureFoundryDeploymentModel,
  AzureFoundryModelFamily,
  CapabilityDeclarations,
  DeploymentModel,
  ModelRuntimeTarget,
  OpenAICompatibleDeploymentModel,
  RuntimeCapability,
} from "@stll/ai-catalog/deployment-capabilities";
import { MODEL_DEFAULTS_LEDGER } from "@stll/ai-catalog/model-defaults-ledger";
import type { ModelDefaultCandidate } from "@stll/ai-catalog/model-defaults-ledger";
import { AI_FAILURE_CODES } from "@stll/api-contract";
import { createSha256 } from "@stll/sha256/bun";

import { env } from "@/api/env";
import {
  type AIRequestServiceTier,
  type DataRegion,
  type ModelLookup,
  modelLookupTask,
  normalizeProviderRegion,
  type OrgAIConfig,
  type OrgAIProviderConfig,
  resolveOrgAIModel,
  resolveOrgAIModelForTask,
} from "@/api/lib/ai-config";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { orgAIConfigStatusError } from "@/api/lib/ai-config-response";
import {
  AZURE_FOUNDRY_API_VERSION,
  azureFoundryConfigState,
  azureFoundryDeploymentModel,
  findAzureFoundryDeployment,
} from "@/api/lib/azure-foundry";
import type {
  AzureFoundryConfigState,
  AzureFoundryDeployment,
  AzureFoundryResource,
} from "@/api/lib/azure-foundry";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  AIDataClass,
  AIRequestPolicy,
  ManagedAIResidency,
} from "@/api/lib/chat/ai-data-policy";
import { anthropicClientOptions } from "@/api/lib/chat/anthropic-config";
import {
  getManagedOpenRouterConfiguration,
  type ManagedOpenRouterCredential,
} from "@/api/lib/chat/openrouter-credential";
import {
  assertManagedOpenRouterModel,
  checkManagedProviderAvailable,
  isManagedProviderAvailable,
  managedProviderUnavailable,
  PROVIDER_DATA_POLICY,
} from "@/api/lib/chat/provider-data-policy";
import { withProviderImageInput } from "@/api/lib/chat/provider-image-input";
import { CHAT_COMPLETIONS_STOP_REASONS } from "@/api/lib/chat/provider-stop-reasons";
import { withProviderStreamContract } from "@/api/lib/chat/provider-stream-contract";
import type { StreamContractTarget } from "@/api/lib/chat/provider-stream-contract";
import type {
  ResolvedTanStackTextModelInfo,
  TanStackTextProvider,
} from "@/api/lib/chat/tanstack-ai-model-info";
import { validateDataUrl } from "@/api/lib/data-url";
import {
  markProviderAdapterError,
  providerAdapterEvidence,
} from "@/api/lib/errors/provider-call-failure";
import {
  providerTransportCode,
  recordProviderSends,
  withRecordedResponse,
  withSendEvidence,
} from "@/api/lib/errors/provider-retry-evidence";
import type { ProviderSendRecord } from "@/api/lib/errors/provider-retry-evidence";
import { registerProviderDiagnosticCredentials } from "@/api/lib/errors/redacted-provider-diagnostic";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  OPENAI_COMPATIBLE_CLIENT_ISOLATION,
  OPENAI_COMPATIBLE_KEYLESS,
  withOpenAICompatibleTextRecovery,
} from "@/api/lib/openai-compatible/adapter";
import {
  findOpenAICompatibleModel,
  openAICompatibleConfigState,
  openAICompatibleDeploymentModel,
} from "@/api/lib/openai-compatible/config";
import type {
  OpenAICompatibleConfigState,
  OpenAICompatibleModel,
} from "@/api/lib/openai-compatible/config";
import {
  createOpenAICompatibleFetch,
  openAICompatibleNetworkPolicy,
} from "@/api/lib/openai-compatible/transport";
import type { OutboundNetworkPolicy } from "@/api/lib/safe-outbound-fetch";
import {
  createManagedOpenRouterText,
  createStellaOpenRouterText,
} from "@/api/lib/stella-openrouter-text-adapter";
import { PROVIDER_PROMPT_CACHING } from "@/api/lib/tanstack-ai-caching";
import type { ProviderPromptCaching } from "@/api/lib/tanstack-ai-caching";
import { isRecord } from "@/api/lib/type-guards";
import {
  MANAGED_MODEL_TIER,
  type ManagedModelTier,
} from "@/api/lib/usage/managed-model-tier";

const AI_PROVIDER_VALUES = new Set<string>(AI_PROVIDERS);
const ANTHROPIC_LEGACY_THINKING_BUDGET_TOKENS = 10_000;
const BYOK_CACHE_MAX = 64;

type StellaOpenRouterTextModelOptions = Omit<
  OpenRouterTextModelOptions,
  "reasoning"
> & {
  // Supported by OpenRouter Chat Completions and its SDK, but currently
  // omitted from @tanstack/ai-openrouter's public model-options type.
  serviceTier?: "default" | "flex" | undefined;
  // The request-level prompt-cache marker OpenRouter forwards to Anthropic
  // models; the adapter spreads it into the SDK request, whose type has it.
  cacheControl?:
    { ttl?: "5m" | "1h" | undefined; type: "ephemeral" } | undefined;
  // Narrowed from the SDK's open enum: an effort must be proven
  // against the target model's declared capability
  // (`resolveReasoningEffort`) before it can be sent.
  reasoning?: { effort: ResolvedReasoningEffort } | undefined;
};

const OPENROUTER_CHAT_MODEL_OPTIONS: StellaOpenRouterTextModelOptions = {};

const isAIProvider = (value: string): value is AIProvider =>
  AI_PROVIDER_VALUES.has(value);

export { AI_PROVIDERS, BYOK_MODEL_OPTIONS };
export { MODEL_TASKS } from "@stll/ai-catalog";
export type { AIProvider, BYOKProvider, ModelTask };

type TanStackTextAdapterFactory = (modelId: string) => AnyTextAdapter;

export type { ResolvedTanStackTextModelInfo, TanStackTextProvider };

const INSTANCE_PROVIDER_PREFERENCE = [
  "openrouter",
  "google",
  "openai",
  "anthropic",
  "bedrock",
  "mistral",
] as const satisfies readonly TanStackAIProvider[];

// Deployment providers run on organization keys only, never as the
// deployment-wide provider.
type MissingInstanceProvider = Exclude<
  TanStackAIProvider,
  (typeof INSTANCE_PROVIDER_PREFERENCE)[number]
>;

true satisfies MissingInstanceProvider extends never ? true : never;

// The provider-native settings preserve reviewed defaults that the unified
// reasoning level cannot express (adaptive thinking without a chosen effort).
// The adapter patch rejects mixing these with top-level reasoning.
type StellaAnthropicThinking = BetaThinkingConfigParam;

type StellaAnthropicTextProviderOptions = AnthropicTextProviderOptions & {
  thinking?: StellaAnthropicThinking | undefined;
  output_config?: BetaOutputConfig | undefined;
};

type AnthropicReasoningEffort = NonNullable<
  NonNullable<StellaAnthropicTextProviderOptions["output_config"]>["effort"]
>;

const isAnthropicReasoningEffort = (
  effort: ResolvedReasoningEffort,
): effort is ResolvedReasoningEffort & AnthropicReasoningEffort =>
  effort !== "none" && effort !== "minimal";

const GOOGLE_THINKING_LEVELS = ["MINIMAL", "LOW", "MEDIUM", "HIGH"] as const;

type GoogleThinkingLevel = (typeof GOOGLE_THINKING_LEVELS)[number];

const resolvedGoogleThinkingLevelSchema = v.pipe(
  v.picklist(GOOGLE_THINKING_LEVELS),
  v.brand("ResolvedGoogleThinkingLevel"),
);

/**
 * A Gemini thinking level derived from a capability-checked reasoning
 * effort. Only `googleThinkingLevelForEffort` produces it, so a
 * literal level the model may reject cannot be written into
 * `thinkingConfig` directly.
 */
type ResolvedGoogleThinkingLevel = v.InferOutput<
  typeof resolvedGoogleThinkingLevelSchema
>;

type StellaGeminiThinkingConfig = Omit<ThinkingConfig, "thinkingLevel"> & {
  thinkingLevel: ResolvedGoogleThinkingLevel;
};

type StellaGeminiTextProviderOptions = Omit<
  GeminiTextProviderOptions,
  "thinkingConfig"
> & {
  serviceTier?: "standard" | "flex" | "priority" | undefined;
  thinkingConfig?: StellaGeminiThinkingConfig | undefined;
};

type StellaOpenAITextProviderOptions = Omit<
  OpenAITextProviderOptions,
  "reasoning"
> & {
  reasoning?: { effort: ResolvedReasoningEffort } | undefined;
};

/**
 * What an Azure OpenAI deployment's request carries: nothing is stored on the
 * resource, and reasoning effort or temperature only when the deployment's
 * underlying model is a catalogued one that takes them
 * (`AZURE_FOUNDRY_FAMILIES`); otherwise both are left to the deployment's
 * defaults (reasoning models reject one, other models the other).
 */
type StellaAzureFoundryOpenAITextProviderOptions = Pick<
  StellaOpenAITextProviderOptions,
  "reasoning" | "temperature"
> & { store: false };

type AzureFoundryModelOptionsByFamily = {
  openai: StellaAzureFoundryOpenAITextProviderOptions;
  anthropic: StellaAnthropicTextProviderOptions;
};

/**
 * Why a provider cannot run: a provider listed without a runtime
 * (`AI_PROVIDERS_WITHOUT_RUNTIME`), or a region stella has no route for.
 */
export type TanStackAIProviderSupport =
  | { supported: true }
  | {
      supported: false;
      reason: "without-runtime";
      provider: AIProviderWithoutRuntime;
      message: string;
    }
  | {
      supported: false;
      reason: "regional-routing-not-implemented";
      message: string;
    };

/**
 * What a request to an OpenAI-compatible server sets beyond the server's
 * defaults: the Chat Completions sampling temperature and output ceiling.
 */
type OpenAICompatibleTextProviderOptions = {
  temperature?: number;
  max_tokens?: number;
};

type TanStackModelOptionsByProvider = {
  anthropic: StellaAnthropicTextProviderOptions;
  azure_foundry: AzureFoundryModelOptionsByFamily[AzureFoundryModelFamily];
  openai_compatible: OpenAICompatibleTextProviderOptions;
  bedrock: BedrockConverseProviderOptions;
  google: StellaGeminiTextProviderOptions;
  mistral: MistralTextProviderOptions;
  openai: StellaOpenAITextProviderOptions;
  openrouter: StellaOpenRouterTextModelOptions;
};

export type TanStackModelOptions<
  TProvider extends TanStackTextProvider = TanStackTextProvider,
> = TanStackModelOptionsByProvider[TProvider];

type ResolvedTanStackTextModelForProvider<
  TProvider extends TanStackAIProvider,
> = {
  adapter: AnyTextAdapter;
  keySource: "byok" | "instance";
  provider: TProvider;
  modelId: string;
  modelOptions: TanStackModelOptions<TProvider>;
  region?: DataRegion | undefined;
  /** Catalog models are described by the catalog, not a deployment. */
  deployment?: undefined;
};

/**
 * An Azure AI Foundry deployment: `modelId` is the deployment name, and
 * `deployment` says how its capabilities are read (its family's declaration,
 * with the catalog row of its underlying model when stella knows it).
 */
type ResolvedAzureFoundryTextModelForFamily<
  TFamily extends AzureFoundryModelFamily,
> = {
  adapter: AnyTextAdapter;
  keySource: "byok";
  provider: "azure_foundry";
  deploymentFamily: TFamily;
  deployment: AzureFoundryDeploymentModel;
  modelId: string;
  modelOptions: AzureFoundryModelOptionsByFamily[TFamily];
  region?: undefined;
};

/**
 * A model on an organization's OpenAI-compatible server: `modelId` is the id
 * the server serves it under, and `deployment` is what the admin declared.
 */
type ResolvedOpenAICompatibleTextModel = {
  adapter: AnyTextAdapter;
  keySource: "byok";
  provider: "openai_compatible";
  deployment: OpenAICompatibleDeploymentModel;
  modelId: string;
  modelOptions: OpenAICompatibleTextProviderOptions;
  region?: undefined;
};

export type ResolvedTanStackTextModel =
  | {
      [
        TProvider in TanStackAIProvider
      ]: ResolvedTanStackTextModelForProvider<TProvider>;
    }[TanStackAIProvider]
  | {
      [
        TFamily in AzureFoundryModelFamily
      ]: ResolvedAzureFoundryTextModelForFamily<TFamily>;
    }[AzureFoundryModelFamily]
  | ResolvedOpenAICompatibleTextModel;

/**
 * The model identity as a run records it: provider and model in one string, so
 * a stored `model_ref` reads the same wherever it was written. A model id is
 * only unique within its provider, so the provider is part of the identity.
 */
export const formatModelRef = ({
  modelId,
  provider,
}: Pick<ResolvedTanStackTextModelInfo, "modelId" | "provider">): string =>
  `${provider}/${modelId}`;

export const isBYOKProvider = (
  provider: AIProvider,
): provider is BYOKProvider => provider in BYOK_MODEL_OPTIONS;

/**
 * A deployment's answer on one capability, from its declaration
 * (`resolveDeploymentCapability`): the gates never name a provider or family.
 */
const deploymentSupports = (
  deployment: DeploymentModel,
  capability: RuntimeCapability,
): boolean =>
  resolveDeploymentCapability(deployment, capability) === "supported";

/**
 * Whether a resolved model can accept a PDF `document` content part in chat.
 * The Mistral text adapter accepts PDF via `document_url` but throws on textual
 * documents; other document-capable providers accept both. See
 * `CHAT_PDF_ATTACHMENT_MODEL_OPTIONS`. A deployment reads its family's
 * declaration.
 */
export const modelAcceptsPdfDocumentInput = (
  model: ModelRuntimeTarget,
): boolean =>
  model.deployment === undefined
    ? isChatPdfAttachmentModelSupported({
        provider: model.provider,
        modelId: model.modelId,
      })
    : deploymentSupports(model.deployment, "pdf-input");

/**
 * Whether a resolved model can accept a textual `document` content part
 * (extracted docx / txt / csv / md) in chat. This is the pdf-task document set
 * (`BYOK_DOCUMENT_INPUT_MODEL_OPTIONS`), which excludes Mistral because its
 * `document_url` path handles PDF only. A deployment reads its family's
 * declaration.
 */
export const modelAcceptsTextualDocumentInput = (
  model: ModelRuntimeTarget,
): boolean =>
  model.deployment === undefined
    ? isBYOKModelRoleSupported({
        provider: model.provider,
        modelId: model.modelId,
        role: "pdf",
      })
    : deploymentSupports(model.deployment, "textual-document-input");

/**
 * Whether a resolved model can run an agent turn, which is a stream that
 * carries tool schemas. Structured output has a non-streaming path the
 * engine falls back to; a tool-carrying chat stream has none, so a model
 * without streaming tool use cannot serve a turn that offers tools at all.
 */
export const modelAcceptsStreamingToolUse = (
  model: ModelRuntimeTarget,
): boolean =>
  model.deployment === undefined
    ? supportsStreamingToolUse(model.modelId)
    : deploymentSupports(model.deployment, "streaming-tool-use");

/** Whether a resolved model reads images, for the chat send gate. */
export const modelImageInputCapability = (
  model: ModelRuntimeTarget,
): ImageInputCapability | undefined =>
  model.deployment === undefined
    ? getModelImageInputCapability({
        provider: model.provider,
        modelId: model.modelId,
      })
    : resolveDeploymentCapability(model.deployment, "image-input");

/** A resolved model as the capability checks read it. */
export const modelRuntimeTarget = (
  model: ModelRuntimeTarget,
): ModelRuntimeTarget =>
  model.deployment === undefined
    ? { provider: model.provider, modelId: model.modelId }
    : {
        provider: model.provider,
        modelId: model.modelId,
        deployment: model.deployment,
      };

/**
 * The catalog id whose output and context limits describe the model behind a
 * request: the requested id on a catalog provider; a deployment's underlying
 * model when its family reads limits per model and stella knows it, else none
 * (the provider's default ceiling and the conservative window apply).
 */
const catalogLimitsModelId = (
  model: ModelRuntimeTarget,
): string | undefined => {
  if (model.deployment === undefined) {
    return model.modelId;
  }
  return deploymentCatalogLimitsModelId(model.deployment);
};

/**
 * The catalog id whose limits describe a deployment: an Azure deployment's
 * underlying model when its family reads limits per model and stella knows
 * it. A model on an OpenAI-compatible server is no catalog model.
 */
const deploymentCatalogLimitsModelId = (
  deployment: DeploymentModel,
): string | undefined => {
  switch (deployment.provider) {
    case "azure_foundry":
      return deploymentSupports(deployment, "catalog-output-limit")
        ? deployment.catalogModelId
        : undefined;
    case "openai_compatible":
      return undefined;
    default:
      deployment satisfies never;
      return panic("Unhandled deployment provider");
  }
};

/** The catalog output limit of the model behind a request, if it has one. */
export const modelOutputTokenLimit = (
  model: ModelRuntimeTarget,
): number | undefined => {
  const limitsModelId = catalogLimitsModelId(model);
  return limitsModelId === undefined
    ? undefined
    : getOutputTokenLimit(limitsModelId);
};

/**
 * The validated deployment `modelId` names on an organization's deployment
 * provider config, as its capabilities are read, if it names one.
 */
export const providerDeploymentModel = (
  providerConfig: OrgAIProviderConfig,
  modelId: string,
): DeploymentModel | undefined => {
  switch (providerConfig.provider) {
    case "azure_foundry": {
      const deployment = findAzureFoundryDeployment(
        azureFoundryConfigState(providerConfig),
        modelId,
      );
      return deployment === undefined
        ? undefined
        : azureFoundryDeploymentModel(deployment);
    }
    case "openai_compatible": {
      const model = findOpenAICompatibleModel(
        openAICompatibleConfigState(
          providerConfig,
          openAICompatibleNetworkPolicy(),
        ),
        modelId,
      );
      return model === undefined
        ? undefined
        : openAICompatibleDeploymentModel(model);
    }
    case "google":
    case "openrouter":
    case "openai":
    case "anthropic":
    case "bedrock":
    case "mistral":
    case "huggingface":
      return undefined;
    default:
      providerConfig satisfies never;
      return panic("Unhandled AI provider configuration");
  }
};

/**
 * The context window of the model a request names, for sizing what it sends:
 * the catalog's for a catalog model or a deployment whose underlying model
 * stella knows, else the conservative default. A deployment's name is never
 * read as a catalog id.
 */
export const modelContextWindowTokens = ({
  provider,
  modelId,
  orgConfig,
}: {
  provider: TanStackTextProvider;
  modelId: string;
  orgConfig: OrgAIConfig | null | undefined;
}): number => {
  if (!isTanStackDeploymentAIProvider(provider)) {
    return getContextWindowTokens(modelId);
  }
  const providerConfig = orgConfig?.providers.find(
    (candidate) => candidate.provider === provider,
  );
  const deployment =
    providerConfig === undefined
      ? undefined
      : providerDeploymentModel(providerConfig, modelId);
  if (deployment === undefined) {
    return DEFAULT_CONTEXT_WINDOW_TOKENS;
  }
  switch (deployment.provider) {
    case "azure_foundry": {
      const limitsModelId = deploymentCatalogLimitsModelId(deployment);
      return limitsModelId === undefined
        ? DEFAULT_CONTEXT_WINDOW_TOKENS
        : getContextWindowTokens(limitsModelId);
    }
    case "openai_compatible":
      return deployment.contextWindowTokens;
    default:
      deployment satisfies never;
      return panic("Unhandled deployment provider");
  }
};

/**
 * How a model on an OpenAI-compatible server caches prompts: the common
 * servers reuse the computed prefix of a request whose start repeats an
 * earlier one; nothing is marked in the request.
 */
const OPENAI_COMPATIBLE_PROMPT_CACHING = {
  mechanism: "implicit-prefix",
  source:
    "OpenAI-compatible servers: prefix reuse is the server's own (automatic prefix caching or a kept prompt cache); stella sends no marker.",
} as const satisfies ProviderPromptCaching;

/** How the provider or deployment behind a model caches prompts. */
export const modelPromptCaching = (
  model: ModelRuntimeTarget,
): ProviderPromptCaching => {
  if (model.deployment === undefined) {
    return PROVIDER_PROMPT_CACHING[model.provider];
  }
  switch (model.deployment.provider) {
    case "azure_foundry":
      return AZURE_FOUNDRY_FAMILY_RUNTIME[model.deployment.family]
        .promptCaching;
    case "openai_compatible":
      return OPENAI_COMPATIBLE_PROMPT_CACHING;
    default:
      model.deployment satisfies never;
      return panic("Unhandled deployment provider");
  }
};

export const isAllowedBYOKModel = (
  provider: AIProvider,
  modelId: string,
): boolean => {
  if (!isBYOKProvider(provider)) {
    return false;
  }

  const allowed: readonly string[] = BYOK_MODEL_OPTIONS[provider];
  return allowed.includes(modelId);
};

export const isAllowedBYOKModelForTask = ({
  provider,
  modelId,
  task,
}: {
  provider: AIProvider;
  modelId: string;
  task: ModelTask;
}): boolean => {
  if (!isBYOKProvider(provider)) {
    return false;
  }

  const allowed: readonly string[] = BYOK_MODEL_OPTIONS[provider];
  return (
    allowed.includes(modelId) &&
    isBYOKModelRoleSupported({
      provider,
      modelId,
      role: MODEL_TASK_OVERRIDE_GROUP[task],
    })
  );
};

type ModelSelectionAvailabilityOptions = {
  dataClass: AIDataClass;
  provider: AIProvider;
  modelId: string;
  orgAIConfig: OrgAIConfig | null | undefined;
  task: ModelTask;
};

export const isModelSelectionAvailableForTask = ({
  dataClass,
  provider,
  modelId,
  orgAIConfig,
  task,
}: ModelSelectionAvailabilityOptions): boolean => {
  if (orgAIConfig) {
    const providerConfig = orgAIConfig.providers.find(
      (candidate) => candidate.provider === provider,
    );
    return (
      providerConfig !== undefined &&
      isTanStackAIProviderSupported({
        provider,
        region: providerRegion(providerConfig),
      }) &&
      isAllowedOrgModelForTask({ providerConfig, modelId, task })
    );
  }
  if (!isAllowedBYOKModelForTask({ provider, modelId, task })) {
    return false;
  }
  return (
    hasConfiguredTanStackInstanceProvider() &&
    (isMockTextAdapterActive() ||
      isManagedProviderAvailable(provider, dataClass)) &&
    getActiveProvider() === provider
  );
};

type StructuredOutputFallbackModelOptions = {
  failedModelId: string;
  orgAIConfig: OrgAIConfig | null | undefined;
  task: ModelTask;
  modelTier: ManagedModelTier;
} & AIRequestPolicy;

/** Select once in catalog order; dispatch still proves admission and policy. */
export const getStructuredOutputFallbackModelId = ({
  failedModelId,
  orgAIConfig,
  task,
  modelTier,
  dataClass,
}: StructuredOutputFallbackModelOptions): string | null => {
  // Managed fast-tier resolution pins every selection to the fast primary.
  if (!orgAIConfig && modelTier === MANAGED_MODEL_TIER.fast) {
    return null;
  }
  const assignedProvider = orgAIConfig
    ? resolveOrgAIModelForTask(orgAIConfig, task)?.provider
    : getActiveProvider();
  for (const provider of TANSTACK_AI_PROVIDERS) {
    if (provider !== assignedProvider) {
      continue;
    }
    for (const modelId of BYOK_MODEL_OPTIONS[provider]) {
      if (
        modelId === failedModelId ||
        !isModelSelectionAvailableForTask({
          dataClass,
          provider,
          modelId,
          orgAIConfig,
          task,
        })
      ) {
        continue;
      }
      if (!orgAIConfig) {
        if (
          !isManagedProviderAvailable(provider, dataClass) ||
          getModelRate(modelId) === undefined
        ) {
          continue;
        }
        if (
          provider === "openrouter" &&
          Result.isError(assertManagedOpenRouterModel(modelId))
        ) {
          continue;
        }
      }
      return `${provider}::${modelId}`;
    }
  }
  return null;
};

type ModelOverride = {
  modelId: string;
  provider?: AIProvider | undefined;
};

/**
 * An organization's validated Azure AI Foundry config: the resource its
 * deployments are served on, and each deployment with its family. It comes
 * only from a validated config (`azureFoundryConfigState`), never from a
 * stored value read directly.
 */
type AzureFoundryRuntimeConfig = {
  resource: AzureFoundryResource;
  deployments: readonly AzureFoundryDeployment[];
};

/**
 * An organization's OpenAI-compatible server as its factory runs it: the API
 * root, the key (absent when the server takes none), its models, and the
 * network policy every request is held to. It comes only from a config that
 * passed `openAICompatibleConfigState`.
 */
type OpenAICompatibleRuntimeConfig = {
  baseURL: string;
  apiKey: string | undefined;
  models: readonly OpenAICompatibleModel[];
  network: OutboundNetworkPolicy;
};

type TanStackModelFactoryOptions = {
  provider: AIProvider;
  region?: DataRegion | undefined;
  anthropicWorkspaceId?: string | undefined;
  azureFoundry?: AzureFoundryRuntimeConfig | undefined;
} & (
  | {
      apiKey: string;
      dataClass: AIDataClass;
      openAICompatible?: undefined;
    }
  // An OpenAI-compatible server is the organization's own, with or without
  // a key: the key travels with its config.
  | {
      apiKey?: undefined;
      dataClass: AIDataClass;
      openAICompatible: OpenAICompatibleRuntimeConfig;
      managedOpenRouterCredential?: undefined;
    }
  | ({
      apiKey?: undefined;
      openAICompatible?: undefined;
      managedOpenRouterCredential?: ManagedOpenRouterCredential | undefined;
    } & AIRequestPolicy)
);

type BedrockTextAdapterConfig = {
  apiKey?: string;
};

let mockTextAdapterFactory: TanStackTextAdapterFactory | undefined;

export const registerTanStackMockTextAdapterFactory = (
  factory: TanStackTextAdapterFactory,
): void => {
  mockTextAdapterFactory = factory;
};

/**
 * The mock factory when it will actually serve requests, otherwise undefined.
 * `USE_MOCK_AI` alone is not enough: the factory is registered by a dev-only
 * module, so a build that never imports it falls through to a real provider
 * with the flag still set.
 */
const activeMockTextAdapterFactory = ():
  TanStackTextAdapterFactory | undefined =>
  env.USE_MOCK_AI === false ? undefined : mockTextAdapterFactory;

/**
 * Whether requests on the deployment's own provider are served by the mock
 * adapter. A request made with an organization's key may still reach its real
 * provider (see `mockAnswersRequest`), so a caller shaping one request must ask
 * `isMockTextAdapter` about that request's adapter instead.
 */
const isMockTextAdapterActive = (): boolean =>
  activeMockTextAdapterFactory() !== undefined;

/**
 * Whether the mock answers a request, given whether the request carries a key
 * its organization configured. A key the user entered wins over the mock, so
 * a local stack with `USE_MOCK_AI="true"` never passes canned text off as the
 * answer of a model the user chose. `"force"` keeps every request on the mock
 * for runs that must be deterministic whatever keys the database holds.
 */
const mockAnswersRequest = ({
  organizationKey,
}: {
  organizationKey: boolean;
}): boolean =>
  isMockTextAdapterActive() &&
  (env.USE_MOCK_AI === "force" || !organizationKey);

/**
 * `mockAnswersRequest` for an organization's whole AI configuration. Without
 * an organization key the request runs on the deployment's provider, which
 * dispatch refuses when none is offered (`REQUIRE_PERSONAL_AI_KEY`), so the
 * mock answers only where that dispatch can reach it.
 */
export const mockAnswersForOrganization = (
  orgConfig: OrgAIConfig | null | undefined,
): boolean => {
  const organizationKey =
    orgConfig?.providers.some((provider) => provider.apiKey !== "") ?? false;
  return (
    mockAnswersRequest({ organizationKey }) &&
    (organizationKey || hasTanStackInstanceProvider())
  );
};

const mockTextAdapters = new WeakSet<AnyTextAdapter>();

/** Whether this adapter is the mock's, so its request is shaped for it. */
export const isMockTextAdapter = (adapter: AnyTextAdapter): boolean =>
  mockTextAdapters.has(adapter);

const decodeModelOverride = (value: string): ModelOverride => {
  const [providerRaw, ...modelParts] = value.split("::");
  const modelId = modelParts.join("::");

  if (providerRaw && modelId && isAIProvider(providerRaw)) {
    return { provider: providerRaw, modelId };
  }

  return { modelId: value };
};

/**
 * Why each provider without a runtime cannot run, total over
 * `AI_PROVIDERS_WITHOUT_RUNTIME`: the list shrinks only by giving a member a
 * runtime or removing it, and this map shrinks with it.
 */
const WITHOUT_RUNTIME_MESSAGE = {
  huggingface:
    "Hugging Face has no runtime in stella. Choose another provider.",
} as const satisfies Record<AIProviderWithoutRuntime, string>;

export const resolveTanStackAIProviderSupport = ({
  provider,
  region,
}: {
  provider: AIProvider;
  region?: DataRegion | undefined;
}): TanStackAIProviderSupport => {
  if (isAIProviderWithoutRuntime(provider)) {
    return {
      supported: false,
      reason: "without-runtime",
      provider,
      message: WITHOUT_RUNTIME_MESSAGE[provider],
    };
  }

  // An Azure deployment is served from the region of the organization's own
  // resource; stella has no regional route to pick for it.
  if (provider === "azure_foundry" && region && region !== "global") {
    return {
      supported: false,
      reason: "regional-routing-not-implemented",
      message:
        "Azure AI Foundry runs in the region of your Azure resource. Use " +
        "the global endpoint setting and choose the resource region in Azure.",
    };
  }

  if (provider === "google" && region && region !== "global") {
    return {
      supported: false,
      reason: "regional-routing-not-implemented",
      message:
        "Google regional routing is not supported by the TanStack AI " +
        "integration yet. Use the global Google Gemini endpoint or another " +
        "supported provider.",
    };
  }

  return { supported: true };
};

export const isTanStackAIProviderSupported = ({
  provider,
  region,
}: {
  provider: AIProvider;
  region?: DataRegion | undefined;
}): boolean => resolveTanStackAIProviderSupport({ provider, region }).supported;

const assertTanStackAIProviderSupport = ({
  provider,
  region,
}: {
  provider: AIProvider;
  region?: DataRegion | undefined;
}): void => {
  const support = resolveTanStackAIProviderSupport({ provider, region });
  if (support.supported) {
    return;
  }

  throw new HandlerError({
    status: 400,
    message: support.message,
  });
};

const resolveTanStackTextProvider = ({
  provider,
  region,
}: {
  provider: AIProvider;
  region?: DataRegion | undefined;
}): TanStackTextProvider => {
  assertTanStackAIProviderSupport({ provider, region });

  switch (provider) {
    case "google":
    case "anthropic":
    case "bedrock":
    case "mistral":
    case "openai":
    case "openrouter":
    case "azure_foundry":
    case "openai_compatible":
      return provider;
    case "huggingface":
      return panic(
        `A provider without a runtime passed the support check: ${provider}`,
      );
    default: {
      provider satisfies never;
      return panic(`Unhandled provider: ${String(provider)}`);
    }
  }
};

const missingProviderCredentialError = (
  provider: AIProvider,
  envVar: string,
): HandlerError<403> =>
  new HandlerError({
    status: 403,
    message: `${envVar} is required for TanStack AI provider "${provider}".`,
  });

const requireCredential = (
  provider: AIProvider,
  value: string | undefined,
  envVar: string,
): string => {
  if (value) {
    return value;
  }
  throw missingProviderCredentialError(provider, envVar);
};

type GeminiChatModel = Parameters<typeof createGeminiChat>[0];

type StellaGeminiTextConfig = GeminiTextConfig<GeminiChatModel>;

/**
 * The `thinkingConfig` that `chat({ reasoning })` asks of a model with the
 * catalog's levels: the request clamped to them the adapter's way, then the
 * thinking level stella's own requests send for that effort.
 */
const geminiThinkingForReasoning = (
  modelId: string,
  request: ReasoningRequest,
  reasoning: AdapterReasoning | false,
): StellaGeminiThinkingConfig | undefined => {
  if (reasoning === false) {
    return undefined;
  }
  const resolved = resolveReasoning(request, reasoning);
  const requested =
    resolved === undefined ? undefined : reasoning.levels[resolved.level];
  const effort =
    requested === undefined
      ? null
      : resolveReasoningEffort({ modelId, requested });
  if (resolved === undefined || effort === null) {
    return undefined;
  }
  return {
    includeThoughts: resolved.summary,
    thinkingLevel: googleThinkingLevelForEffort(effort),
  };
};

/**
 * `options` with `chat({ reasoning })` answered from the catalog's levels
 * for an offered model, as a `thinkingConfig` in place of the one the
 * adapter would build from its own table. Any other id keeps that table.
 */
const withCatalogThinking = (
  options: TextOptions<GeminiTextProviderOptions>,
): TextOptions<GeminiTextProviderOptions> => {
  const { reasoning: request, ...rest } = options;
  const reasoning = getAdapterReasoning({
    provider: "google",
    modelId: options.model,
  });
  if (request === undefined || reasoning === undefined) {
    return options;
  }
  const thinkingConfig = geminiThinkingForReasoning(
    options.model,
    request,
    reasoning,
  );
  if (thinkingConfig === undefined) {
    return rest;
  }
  const modelOptions: StellaGeminiTextProviderOptions = {
    ...rest.modelOptions,
    thinkingConfig,
  };
  return { ...rest, modelOptions };
};

type GeminiStructuredOutputOptions = Parameters<
  GeminiTextAdapter<GeminiChatModel>["structuredOutput"]
>[0];

/**
 * The Gemini adapter with the `chat({ reasoning })` levels of every offered
 * model taken from the catalog. The adapter reads its own table inside a
 * private method, so the levels arrive as the `thinkingConfig` that table
 * would have produced.
 */
class StellaGeminiTextAdapter extends GeminiTextAdapter<GeminiChatModel> {
  override chatStream(
    options: TextOptions<GeminiTextProviderOptions>,
  ): AsyncIterable<AdapterYieldChunk> {
    return super.chatStream(withCatalogThinking(options));
  }

  override async structuredOutput(
    options: GeminiStructuredOutputOptions,
  ): ReturnType<GeminiTextAdapter<GeminiChatModel>["structuredOutput"]> {
    return await super.structuredOutput({
      ...options,
      chatOptions: withCatalogThinking(options.chatOptions),
    });
  }

  override structuredOutputStream(
    options: GeminiStructuredOutputOptions,
  ): AsyncIterable<AdapterYieldChunk> {
    return super.structuredOutputStream({
      ...options,
      chatOptions: withCatalogThinking(options.chatOptions),
    });
  }
}

/** Every model the catalog offers, admitted as for Anthropic below. */
const stellaGeminiChat = extendAdapter(
  (model: GeminiChatModel, config: StellaGeminiTextConfig) =>
    new StellaGeminiTextAdapter(config, model),
  BYOK_MODEL_OPTIONS.google.map((modelId) =>
    createModel(modelId, ["text"] as const),
  ),
);

export const createStellaGeminiChat = (
  model: Parameters<typeof stellaGeminiChat>[0],
  apiKey: string,
  config?: Omit<StellaGeminiTextConfig, "apiKey">,
): StellaGeminiTextAdapter => stellaGeminiChat(model, { apiKey, ...config });

const createExtendedGeminiAdapter = (
  modelId: string,
  apiKey: string,
): AnyTextAdapter => {
  const gemini = extendAdapter(createStellaGeminiChat, [
    createModel(modelId, {
      input: ["text", "image", "document"] as const,
      features: ["structured_outputs"] as const,
    }),
  ]);
  return gemini(modelId, apiKey);
};

type AdapterChatOptions = Parameters<AnyTextAdapter["chatStream"]>[0];
type AdapterRunError = Extract<
  AdapterYieldChunk,
  { type: typeof EventType.RUN_ERROR }
>;

type AdapterLogger = AdapterChatOptions["logger"];

/**
 * `logger`, also recording the socket code of the failure an adapter logs
 * as fatal. The Gemini and Bedrock adapters take no `wrapFetch`, and log the
 * failure they then report as a `RUN_ERROR` without it.
 */
const recordingLogger = (
  logger: AdapterLogger,
  record: ProviderSendRecord,
): AdapterLogger =>
  new Proxy(logger, {
    get: (target, key) => {
      if (key === "errors") {
        const errors: AdapterLogger["errors"] = (message, meta) => {
          const code = providerTransportCode(meta?.["error"]);
          if (record.evidence === undefined && code !== undefined) {
            record.evidence = { code };
          }
          target.errors(message, meta);
        };
        return errors;
      }
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") {
        return value;
      }
      const bound: unknown = value.bind(target);
      return bound;
    },
  });

/** `options` with its requests recorded into `record`. */
const recordedOptions = (
  options: AdapterChatOptions,
  record: ProviderSendRecord,
): AdapterChatOptions => ({
  ...options,
  logger: recordingLogger(options.logger, record),
  wrapFetch: recordProviderSends({
    record,
    signal: options.request?.signal ?? options.abortController?.signal,
    outer: options.wrapFetch,
  }),
});

/**
 * A `RUN_ERROR`'s evidence with what its last request recorded: the retry
 * hints and the request id join the provider's body, and a request that got
 * no response, which has no body, is its socket code. A per-call `wrapFetch`
 * makes some adapters (OpenRouter) send through a client of their own for
 * that call, which skips any projection installed on the adapter's client,
 * so the record is what keeps the request id.
 */
const runErrorEvidence = (
  chunk: AdapterRunError,
  record: ProviderSendRecord,
): Record<string, unknown> | undefined => {
  const recorded = record.evidence;
  if (recorded === undefined) {
    return isRecord(chunk.rawEvent) ? chunk.rawEvent : undefined;
  }
  if (isRecord(chunk.rawEvent)) {
    return withRecordedResponse(chunk.rawEvent, recorded);
  }
  if (chunk.rawEvent !== undefined) {
    return undefined;
  }
  return recorded.code === undefined ? undefined : { code: recorded.code };
};

/**
 * Marks every failure the provider adapter itself raises or reports, so the
 * generation layer tells a provider request that got no response from the
 * same socket failure anywhere else in a run (an MCP connection, a
 * middleware's database or cache call), which it does not retry
 * (`providerFailureKind`). Each call's requests go through
 * `recordProviderSends`, so the retry hints and the socket code TanStack's
 * `RUN_ERROR` projection drops join its evidence.
 */
const withProviderFailureOrigin = (adapter: AnyTextAdapter): AnyTextAdapter => {
  const marked = async function* (
    record: ProviderSendRecord,
    stream: AsyncIterable<AdapterYieldChunk>,
  ): AsyncIterable<AdapterYieldChunk> {
    const iterator = stream[Symbol.asyncIterator]();
    // Set once the adapter's stream has finished on its own, by ending or by
    // throwing; any other exit (the reader stopped early) closes it here.
    let settled = false;
    try {
      for (;;) {
        const step = await Result.tryPromise(async () => await iterator.next());
        if (Result.isError(step)) {
          settled = true;
          // Both mark the adapter's own error in place; it is rethrown as is.
          const failure = step.error.cause;
          markProviderAdapterError(withSendEvidence(failure, record));
          throw failure;
        }
        if (step.value.done === true) {
          settled = true;
          return;
        }
        const chunk = step.value.value;
        if (chunk.type !== EventType.RUN_ERROR) {
          yield chunk;
          continue;
        }
        const evidence = runErrorEvidence(chunk, record);
        yield evidence === undefined
          ? chunk
          : { ...chunk, rawEvent: providerAdapterEvidence(evidence) };
      }
    } finally {
      if (!settled) {
        const closed = await Result.tryPromise(
          async () => await iterator.return?.(),
        );
        // Best effort: the reader already stopped, so a close that fails has
        // no one left to tell.
        closed.match({ err: () => undefined, ok: () => undefined });
      }
    }
  };
  const chatStream: AnyTextAdapter["chatStream"] = (options) => {
    const record: ProviderSendRecord = { evidence: undefined };
    return marked(record, adapter.chatStream(recordedOptions(options, record)));
  };
  const structuredOutput: AnyTextAdapter["structuredOutput"] = async (
    options,
  ) => {
    const record: ProviderSendRecord = { evidence: undefined };
    const output = await Result.tryPromise(
      async () =>
        await adapter.structuredOutput({
          ...options,
          chatOptions: recordedOptions(options.chatOptions, record),
        }),
    );
    if (Result.isError(output)) {
      // Both mark the adapter's own error in place; it is rethrown as is.
      const failure = output.error.cause;
      markProviderAdapterError(withSendEvidence(failure, record));
      throw failure;
    }
    return output.value;
  };
  const originalStream = adapter.structuredOutputStream;
  const structuredOutputStream: AnyTextAdapter["structuredOutputStream"] =
    originalStream === undefined
      ? undefined
      : (options) => {
          const record: ProviderSendRecord = { evidence: undefined };
          return marked(
            record,
            originalStream.call(adapter, {
              ...options,
              chatOptions: recordedOptions(options.chatOptions, record),
            }),
          );
        };
  return new Proxy(adapter, {
    get: (target, key) => {
      if (key === "chatStream") {
        return chatStream;
      }
      if (key === "structuredOutput") {
        return structuredOutput;
      }
      if (key === "structuredOutputStream") {
        return structuredOutputStream;
      }
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") {
        return value;
      }
      const bound: unknown = value.bind(target);
      return bound;
    },
  });
};

/**
 * A provider SDK client sends each request once. The generation layer
 * (`withProviderRetryWait`) owns every retry, so each send passes the checks
 * it makes before a dispatch; an SDK retry would send the same request again
 * below them. `provider-retry-policy.ts` restates what the SDKs retried, and
 * `tanstack-ai-models.retries.test.ts` holds every provider to one request
 * per attempt.
 */
const SDK_RETRIES_OFF = { maxRetries: 0 } as const;

type AnthropicAdapterOptions = {
  modelId: string;
  apiKey: string;
  anthropicWorkspaceId: string | undefined;
  /**
   * Where the Messages API is served when it is not Anthropic's own: an
   * Azure AI Foundry resource's `/anthropic` path. Absent sends to
   * api.anthropic.com.
   */
  baseURL?: string | undefined;
};

type AnthropicChatModel = Parameters<typeof createAnthropicChat>[0];
type StellaAnthropicTextConfig = AnthropicTextConfig<AnthropicChatModel>;

/**
 * The Anthropic Messages adapter with tools-and-schema support taken from
 * the catalog, which declares it for every offered model. An id the catalog
 * does not offer (an Azure AI Foundry deployment name, a dev model) keeps
 * the adapter's own table.
 */
class StellaAnthropicTextAdapter extends AnthropicTextAdapter<AnthropicChatModel> {
  override supportsCombinedToolsAndSchema(): boolean {
    return (
      getCombinedToolsAndSchema({
        provider: "anthropic",
        modelId: this.model,
      }) ?? super.supportsCombinedToolsAndSchema()
    );
  }
}

/**
 * Every model the catalog offers, admitted beside the ones the adapter lists
 * into the factory's types the way TanStack admits custom models
 * (`extendAdapter`, which changes nothing at run time).
 */
const stellaAnthropicChat = extendAdapter(
  (model: AnthropicChatModel, config: StellaAnthropicTextConfig) =>
    new StellaAnthropicTextAdapter(config, model),
  BYOK_MODEL_OPTIONS.anthropic.map((modelId) =>
    createModel(modelId, ["text"] as const),
  ),
);

export const createStellaAnthropicChat = (
  model: Parameters<typeof stellaAnthropicChat>[0],
  apiKey: string,
  config?: Omit<StellaAnthropicTextConfig, "apiKey">,
): StellaAnthropicTextAdapter =>
  stellaAnthropicChat(model, { apiKey, ...config });

type OpenAIChatModel = Parameters<typeof createOpenaiChat>[0];

/** OpenAI's own API, the only endpoint stella's OpenAI adapter speaks to. */
const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

/**
 * stella's adapter speaks to OpenAI's own API only: the config takes no
 * `baseURL` and no `fetch`, the two settings with which the upstream adapter
 * turns its mid-conversation channels off by default.
 */
type StellaOpenAITextConfig = Omit<
  OpenAITextConfig,
  "baseURL" | "fetch" | "midConversationChannels"
>;

/**
 * The OpenAI Responses adapter with its per-model mid-conversation channels
 * and `chat({ reasoning })` levels taken from the catalog, which declares
 * both for every offered model. An id the catalog does not offer keeps the
 * adapter's own table.
 */
class StellaOpenAITextAdapter extends OpenAITextAdapter<OpenAIChatModel> {
  // A redeclaration only: the constructor below sets it once.
  declare readonly midConversationChannels: MidConversationChannels | undefined;

  constructor(config: StellaOpenAITextConfig, model: OpenAIChatModel) {
    // The endpoint is pinned, so the SDK's `OPENAI_BASE_URL` cannot move the
    // client to another one, and the channels are on because it is OpenAI's.
    super(
      {
        ...config,
        baseURL: OPENAI_API_BASE_URL,
        midConversationChannels: true,
      },
      model,
    );
    const declared = getOpenAIMidConversationChannels(model);
    if (declared !== undefined) {
      this.midConversationChannels = declared ?? undefined;
    }
  }

  protected override modelReasoning(model: string): ModelReasoning | undefined {
    return (
      getAdapterReasoning({ provider: "openai", modelId: model }) ??
      super.modelReasoning(model)
    );
  }

  /**
   * The adapter drops sampling and asks for encrypted reasoning for every
   * model in its reasoning table; a model that reasons by the catalog's
   * levels above gets the same request.
   */
  protected override mapOptionsToRequest(
    options: Parameters<OpenAITextAdapter<OpenAIChatModel>["chatStream"]>[0],
  ) {
    const request = super.mapOptionsToRequest(options);
    const reasoning = getAdapterReasoning({
      provider: "openai",
      modelId: options.model,
    });
    if (reasoning === undefined || reasoning === false) {
      return request;
    }
    const {
      temperature: _temperature,
      top_p: _topP,
      top_logprobs: _topLogprobs,
      ...withoutSampling
    } = request;
    const sampled =
      request.reasoning?.effort === "none" ? request : withoutSampling;
    const { include } = sampled;
    if (options.modelOptions?.include !== undefined) {
      return sampled;
    }
    const encrypted: NonNullable<typeof include> = [
      "reasoning.encrypted_content",
    ];
    if (include === undefined || include === null) {
      return { ...sampled, include: encrypted };
    }
    return include.includes("reasoning.encrypted_content")
      ? sampled
      : { ...sampled, include: [...encrypted, ...include] };
  }
}

/** Every model the catalog offers, admitted as for Anthropic above. */
const stellaOpenAIChat = extendAdapter(
  (model: OpenAIChatModel, config: StellaOpenAITextConfig) =>
    new StellaOpenAITextAdapter(config, model),
  BYOK_MODEL_OPTIONS.openai.map((modelId) =>
    createModel(modelId, ["text"] as const),
  ),
);

export const createStellaOpenAIChat = (
  model: Parameters<typeof stellaOpenAIChat>[0],
  apiKey: string,
  config?: Omit<StellaOpenAITextConfig, "apiKey">,
): StellaOpenAITextAdapter => stellaOpenAIChat(model, { apiKey, ...config });

const createExtendedAnthropicAdapter = ({
  modelId,
  apiKey,
  anthropicWorkspaceId,
  baseURL,
}: AnthropicAdapterOptions): AnyTextAdapter => {
  const anthropic = extendAdapter(createStellaAnthropicChat, [
    createModel(modelId, {
      input: ["text", "image", "document"] as const,
      features: ["structured_outputs"] as const,
    }),
  ]);
  return anthropic(modelId, apiKey, {
    ...anthropicClientOptions(anthropicWorkspaceId),
    ...(baseURL === undefined ? {} : { baseURL }),
    ...SDK_RETRIES_OFF,
  });
};

const createExtendedOpenAIAdapter = (
  modelId: string,
  apiKey: string,
): AnyTextAdapter => {
  const openai = extendAdapter(createStellaOpenAIChat, [
    createModel(modelId, {
      input: ["text", "image", "document"] as const,
      features: ["structured_outputs"] as const,
    }),
  ]);
  return openai(modelId, apiKey, SDK_RETRIES_OFF);
};

/** The Messages API version the Anthropic SDK sends, sent by the probe too. */
const ANTHROPIC_VERSION = "2023-06-01";

type FamilyAdapterOptions = {
  /** The deployment name, which both APIs take as `model`. */
  deployment: string;
  apiKey: string;
  /** The family's base URL on the organization's resource. */
  baseURL: string;
};

type FamilyProbeRequest = {
  url: URL;
  headers: Record<string, string>;
  body: string;
};

type FamilyProbe = {
  /** The smallest request the deployment answers on the family's API. */
  request: (options: FamilyAdapterOptions) => FamilyProbeRequest;
  /** The model the reply says served it, if it names one. */
  servedModel: (reply: {
    headers: Headers;
    body: unknown;
  }) => string | undefined;
  /**
   * Why a successful HTTP reply still carries no generation, with the
   * provider's diagnostic; `undefined` when the reply generated.
   */
  generationFailure: (body: unknown) => string | undefined;
};

type AzureFoundryFamilyRuntime = {
  /** How settings and messages name the family. */
  label: string;
  /** One of the family's models, as a validation message names it. */
  modelNoun: string;
  /**
   * The catalog provider whose API the family's adapter speaks (the one whose
   * catalog describes the family's models). Its stop reasons, output ceiling
   * option, transcript rules and structured-output budget apply to the
   * family's requests.
   */
  wire: TanStackAIProvider;
  /** Where the family is served on a resource. */
  baseURL: (resource: AzureFoundryResource) => string;
  createAdapter: (options: FamilyAdapterOptions) => AnyTextAdapter;
  probe: FamilyProbe;
  promptCaching: ProviderPromptCaching;
  capabilities: CapabilityDeclarations;
};

/**
 * What the reply reports serving. Azure names the underlying model in
 * `x-ms-served-model` (the body's `model` repeats the deployment name on the
 * Responses API); a body `model` is the fallback.
 * `azureFoundryCatalogModelId` ignores a value equal to the deployment name.
 */
const servedModelOf = ({
  headers,
  body,
}: {
  headers: Headers;
  body: unknown;
}): string | undefined => {
  const header = headers.get("x-ms-served-model")?.trim();
  if (header !== undefined && header.length > 0) {
    return header;
  }
  const model = isRecord(body) ? body["model"] : undefined;
  return typeof model === "string" && model.length > 0 ? model : undefined;
};

/**
 * A Responses reply can answer HTTP 200 with `status: "failed"` and an
 * `error` object. `incomplete` (the probe's small output limit reached) is a
 * generation.
 */
const responsesGenerationFailure = (body: unknown): string | undefined => {
  if (!isRecord(body) || body["status"] !== "failed") {
    return undefined;
  }
  const error = body["error"];
  const message = isRecord(error) ? error["message"] : undefined;
  return typeof message === "string" && message.length > 0
    ? message
    : "the response failed";
};

/**
 * An Azure OpenAI deployment through the Responses API. Image input depends
 * on the model behind the deployment, so images go through and a deployment
 * without vision rejects them; document parts are not offered.
 */
const createAzureOpenAIAdapter = ({
  deployment,
  apiKey,
  baseURL,
}: FamilyAdapterOptions): AnyTextAdapter => {
  const azure = extendAdapter(createAzureOpenaiText, [
    createModel(deployment, {
      input: ["text", "image"] as const,
      features: ["structured_outputs"] as const,
    }),
  ]);
  // The adapter appends `?api-version=` to every request; `v1` is the only
  // value the resource's `/openai/v1` surface accepts.
  return azure(deployment, apiKey, {
    baseURL,
    apiVersion: AZURE_FOUNDRY_API_VERSION,
    ...SDK_RETRIES_OFF,
  });
};

/**
 * How stella runs each model family an Azure AI Foundry deployment can serve,
 * total over `AZURE_FOUNDRY_MODEL_FAMILIES`: a family without a row, or a row
 * without a capability decision, fails typecheck.
 */
export const AZURE_FOUNDRY_FAMILY_RUNTIME = {
  openai: {
    label: "OpenAI",
    modelNoun: "an OpenAI model",
    wire: AZURE_FOUNDRY_FAMILIES.openai.catalogProvider,
    baseURL: ({ host }) => `https://${host}/openai/v1`,
    createAdapter: createAzureOpenAIAdapter,
    probe: {
      request: ({ deployment, apiKey, baseURL }) => {
        const url = new URL(`${baseURL}/responses`);
        // The same query the runtime adapter sends, so a pass here is a
        // pass there.
        url.searchParams.set("api-version", AZURE_FOUNDRY_API_VERSION);
        return {
          url,
          headers: { "api-key": apiKey, "content-type": "application/json" },
          body: JSON.stringify({
            model: deployment,
            input: "Reply with OK.",
            max_output_tokens: 16,
            store: false,
          }),
        };
      },
      servedModel: servedModelOf,
      generationFailure: responsesGenerationFailure,
    },
    promptCaching: {
      mechanism: "implicit-prefix",
      source:
        "Azure OpenAI prompt caching: automatic over the shared prefix of a supported deployment; stella sends no routing key.",
    },
    capabilities: AZURE_FOUNDRY_FAMILIES.openai.capabilities,
  },
  anthropic: {
    label: "Claude",
    modelNoun: "a Claude model",
    wire: AZURE_FOUNDRY_FAMILIES.anthropic.catalogProvider,
    // Claude is served only on the resource's Foundry host, under the same
    // resource name as its other hosts: `/anthropic` on
    // `*.openai.azure.com` or `*.cognitiveservices.azure.com` answers 401.
    baseURL: ({ name }) => `https://${name}.services.ai.azure.com/anthropic`,
    createAdapter: ({ deployment, apiKey, baseURL }) =>
      createExtendedAnthropicAdapter({
        modelId: deployment,
        apiKey,
        anthropicWorkspaceId: undefined,
        baseURL,
      }),
    probe: {
      request: ({ deployment, apiKey, baseURL }) => ({
        url: new URL(`${baseURL}/v1/messages`),
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: deployment,
          max_tokens: 1,
          messages: [{ role: "user", content: "Reply with OK." }],
        }),
      }),
      servedModel: servedModelOf,
      // The Messages API reports a failed generation as an HTTP error.
      generationFailure: () => undefined,
    },
    promptCaching: {
      mechanism: "breakpoints",
      source:
        "Claude on Azure AI Foundry: Messages API prompt caching, block `cache_control` markers and the request-level marker.",
    },
    capabilities: AZURE_FOUNDRY_FAMILIES.anthropic.capabilities,
  },
} as const satisfies Record<AzureFoundryModelFamily, AzureFoundryFamilyRuntime>;

type OpenRouterAdapterOptions = { modelId: string } & (
  | { keySource: "byok"; apiKey: string }
  | {
      keySource: "instance";
      credential: ManagedOpenRouterCredential;
      managedAIResidency: ManagedAIResidency;
    }
);

const createExtendedOpenRouterAdapter = ({
  modelId,
  ...policy
}: OpenRouterAdapterOptions): AnyTextAdapter => {
  const openrouter = extendAdapter(
    (model: Parameters<typeof createStellaOpenRouterText>[0], key: string) => {
      switch (policy.keySource) {
        case "byok":
          return createStellaOpenRouterText(model, key);
        case "instance": {
          const adapter = createManagedOpenRouterText({
            model,
            credential: policy.credential,
            managedAIResidency: policy.managedAIResidency,
          });
          if (Result.isError(adapter)) {
            throw adapter.error;
          }
          return adapter.value;
        }
        default:
          policy satisfies never;
          return panic("Unhandled OpenRouter key source");
      }
    },
    [
      createModel(modelId, {
        input: ["text", "image", "document"] as const,
        features: ["structured_outputs"] as const,
        modelOptions: OPENROUTER_CHAT_MODEL_OPTIONS,
      }),
    ],
  );
  return openrouter(
    modelId,
    policy.keySource === "byok" ? policy.apiKey : policy.credential.apiKey,
  );
};

const createExtendedMistralAdapter = (
  modelId: string,
  apiKey: string,
): AnyTextAdapter => {
  const mistral = extendAdapter(createMistralText, [
    createModel(modelId, {
      input: ["text", "image"] as const,
      features: ["structured_outputs"] as const,
    }),
  ]);
  return mistral(modelId, apiKey);
};

type BedrockTextOptions = Parameters<
  BedrockConverseTextAdapter<never>["chatStream"]
>[0];
type BedrockStreamInput = Parameters<
  BedrockConverseTextAdapter<never>["sendStream"]
>[0];
type BedrockInput = Parameters<BedrockConverseTextAdapter<never>["send"]>[0];

/** Where a Bedrock request input carries its run's cancel. */
const REQUEST_SIGNAL = Symbol("bedrock request signal");

const requestOptionsOf = (input: object): { abortSignal?: AbortSignal } => {
  const signal: unknown = Reflect.get(input, REQUEST_SIGNAL);
  return signal instanceof AbortSignal ? { abortSignal: signal } : {};
};

/**
 * `part` with an image given as a data URL (how a chat attachment reaches the
 * model, `createRawChatFilePart`) carried as its inline bytes, the only image
 * source Converse reads. The payload is bounded by the chat attachment limit
 * before it is decoded. Any other URL is left as it is for the adapter to
 * refuse: nothing is fetched on the model's behalf.
 */
const withInlineImageBytes = (part: ContentPart): ContentPart => {
  if (part.type !== "image" || part.source.type !== "url") {
    return part;
  }
  const inline = validateDataUrl({
    maxBytes: FILE_SIZE_LIMIT_BYTES.chatContextFile,
    url: part.source.value,
  });
  return Result.isError(inline)
    ? part
    : {
        ...part,
        source: {
          type: "data",
          value: inline.value.payload,
          mimeType: inline.value.mimeType,
        },
      };
};

const withContent = (
  message: ModelMessage,
  content: ContentPart[],
): ModelMessage => ({ ...message, content });

const withInlineImages = (messages: ModelMessage[]): ModelMessage[] =>
  messages.map((message) =>
    Array.isArray(message.content)
      ? withContent(message, message.content.map(withInlineImageBytes))
      : message,
  );

// The AWS SDK's default Node HTTP/2 transport closes Converse streams early in Bun.
class BunBedrockTextAdapter extends BedrockConverseTextAdapter<never> {
  private readonly requestHandler = new FetchHttpHandler();

  // One attempt per request, as `SDK_RETRIES_OFF` asks of the other
  // clients: AWS standard mode makes three, and an explicit `maxAttempts`
  // also outranks `AWS_MAX_ATTEMPTS`.
  protected override buildClientConfig(
    resolved: ResolvedBedrockAuth,
    region: string,
    endpoint: string | undefined,
  ) {
    return {
      ...super.buildClientConfig(resolved, region, endpoint),
      maxAttempts: 1,
    };
  }

  protected override async getClient() {
    const client = await super.getClient();
    client.config.requestHandler = this.requestHandler;
    return client;
  }

  // The run's cancel travels with the input built for it: every request path
  // (streaming, structured, structured streaming) builds on this input, and
  // spreading it keeps the symbol-keyed signal, which no command serializes.
  // Its images go inline, the one form Converse reads.
  protected override buildInput(options: BedrockTextOptions) {
    const input = super.buildInput({
      ...options,
      messages: withInlineImages(options.messages),
    });
    const signal = options.request?.signal;
    if (signal) {
      Reflect.set(input, REQUEST_SIGNAL, signal);
    }
    return input;
  }

  // The run's cancel reaches the request and closes its connection.
  protected override async sendStream(input: BedrockStreamInput) {
    const { ConverseStreamCommand } = await this.importBedrockRuntime();
    const response = await (
      await this.getClient()
    ).send(new ConverseStreamCommand(input), requestOptionsOf(input));
    if (!response.stream) {
      throw new HandlerError({
        status: 502,
        code: "internal_error",
        message: "Bedrock Converse returned no stream.",
      });
    }
    return response.stream;
  }

  protected override async send(input: BedrockInput) {
    const { ConverseCommand } = await this.importBedrockRuntime();
    return await (
      await this.getClient()
    ).send(new ConverseCommand(input), requestOptionsOf(input));
  }
}

const createBedrockTextAdapter = (
  model: never,
  config?: BedrockTextAdapterConfig,
): AnyTextAdapter => {
  const adapter = new BunBedrockTextAdapter(config ?? {}, model);
  return {
    kind: "text",
    name: adapter.name,
    model: adapter.model,
    "~types": adapter["~types"],
    // oxlint-disable-next-line arrow-body-style -- block keeps the external-boundary suppression scoped to Reflect.apply
    chatStream: (options) => {
      // oxlint-disable-next-line typescript/no-unsafe-return, typescript/unbound-method -- widens TanStack's erroneous `never` Bedrock method parameter through an explicit structural adapter
      return Reflect.apply(adapter.chatStream, adapter, [options]);
    },
    // oxlint-disable-next-line arrow-body-style -- block keeps the external-boundary suppression scoped to Reflect.apply
    structuredOutput: async (options) => {
      // oxlint-disable-next-line typescript/no-unsafe-return, typescript/unbound-method -- same Bedrock generic widening boundary as chatStream
      return await Reflect.apply(adapter.structuredOutput, adapter, [options]);
    },
    // Structured output is a forced tool call, and Converse refuses a
    // toolConfig on a streaming request for a model that declares no
    // streaming tool use. `structuredOutputStream` is optional on the
    // adapter contract: withholding it routes the engine through its own
    // fallback, one awaited `structuredOutput` call on the non-streaming
    // Converse API, which those models do accept. A streaming consumer
    // still sees a complete run, with the object in one delta.
    ...(supportsStreamingToolUse(adapter.model)
      ? {
          // oxlint-disable-next-line arrow-body-style -- block keeps the external-boundary suppression scoped to Reflect.apply
          structuredOutputStream: (options) => {
            // oxlint-disable-next-line typescript/no-unsafe-return, typescript/unbound-method -- same Bedrock generic widening boundary as chatStream
            return Reflect.apply(adapter.structuredOutputStream, adapter, [
              options,
            ]);
          },
        }
      : {}),
    // oxlint-disable-next-line arrow-body-style -- block keeps the external-boundary suppression scoped to Reflect.apply
    supportsCombinedToolsAndSchema: (options) => {
      // oxlint-disable-next-line typescript/no-unsafe-return, typescript/unbound-method -- same Bedrock generic widening boundary as chatStream
      return Reflect.apply(adapter.supportsCombinedToolsAndSchema, adapter, [
        options,
      ]);
    },
  };
};

const createExtendedBedrockAdapter = (
  modelId: string,
  apiKey: string | undefined,
): AnyTextAdapter => {
  const bedrock = extendAdapter(createBedrockTextAdapter, [
    createModel(modelId, {
      input: ["text", "image", "document"] as const,
      features: ["structured_outputs"] as const,
    }),
  ]);
  return apiKey ? bedrock(modelId, { apiKey }) : bedrock(modelId);
};

/** The validated deployment a deployment factory was asked for. */
const azureFoundryDeploymentFor = (
  config: AzureFoundryRuntimeConfig | undefined,
  modelId: string,
): AzureFoundryDeployment => {
  // Resolution admits only an organization's validated deployments
  // (`orgDeploymentModelError`) before it asks a factory for one.
  const deployment = config?.deployments.find(({ name }) => name === modelId);
  return (
    deployment ??
    panic("An Azure AI Foundry factory serves only validated deployments")
  );
};

/** The model an OpenAI-compatible factory was asked for. */
const openAICompatibleModelFor = (
  config: OpenAICompatibleRuntimeConfig | undefined,
  modelId: string,
): OpenAICompatibleModel => {
  // Resolution admits only the organization's listed models
  // (`orgDeploymentModelError`) before it asks a factory for one.
  const model = config?.models.find(({ id }) => id === modelId);
  return (
    model ?? panic("An OpenAI-compatible factory serves only the listed models")
  );
};

type FactoryDeploymentOptions = Pick<
  TanStackModelFactoryOptions,
  "provider" | "azureFoundry" | "openAICompatible"
>;

/**
 * Who decides an adapter's stream for `modelId`: a catalog provider itself,
 * or the API a deployment speaks (`deploymentWireProvider`). A provider
 * without a runtime has none; only a mock adapter is built for it.
 */
const streamContractTargetFor = (
  options: FactoryDeploymentOptions,
  modelId: string,
): StreamContractTarget | undefined => {
  const { provider } = options;
  switch (provider) {
    case "google":
    case "anthropic":
    case "bedrock":
    case "mistral":
    case "openai":
    case "openrouter":
      return provider;
    case "azure_foundry": {
      const deployment = azureFoundryDeploymentModel(
        azureFoundryDeploymentFor(options.azureFoundry, modelId),
      );
      const wire = deploymentWireProvider(deployment);
      return {
        provider,
        wire,
        stopReasons: wire,
        catalogModelId: deployment.catalogModelId,
      };
    }
    case "openai_compatible":
      return {
        provider,
        wire: deploymentWireProvider(
          openAICompatibleDeploymentModel(
            openAICompatibleModelFor(options.openAICompatible, modelId),
          ),
        ),
        stopReasons: CHAT_COMPLETIONS_STOP_REASONS,
        catalogModelId: undefined,
      };
    case "huggingface":
      return undefined;
    default: {
      provider satisfies never;
      return panic(`Unhandled provider: ${String(provider)}`);
    }
  }
};

export const createTanStackTextAdapterFactory = (
  options: TanStackModelFactoryOptions,
): TanStackTextAdapterFactory => {
  if (options.provider === "bedrock" && options.apiKey?.trim().length === 0) {
    throw missingProviderCredentialError(options.provider, "BEDROCK_API_KEY");
  }

  // Only a BYOK factory carries a key; the deployment's own factory reads its
  // key from the environment. An OpenAI-compatible server is the
  // organization's own whether or not it takes a key.
  const mockFactory = mockAnswersRequest({
    organizationKey:
      (options.apiKey !== undefined && options.apiKey !== "") ||
      options.openAICompatible !== undefined,
  })
    ? activeMockTextAdapterFactory()
    : undefined;
  if (mockFactory !== undefined) {
    // A mock adapter is held to the same contract, so tests and local runs
    // read what production reads.
    return (modelId) => {
      const adapter = withProviderStreamContract(
        mockFactory(modelId),
        streamContractTargetFor(options, modelId),
      );
      mockTextAdapters.add(adapter);
      return adapter;
    };
  }
  if (options.apiKey === undefined && options.openAICompatible === undefined) {
    // A deployment provider runs on an organization's config only; there is
    // no deployment-wide credential to fall back on.
    const availability = isTanStackDeploymentAIProvider(options.provider)
      ? Result.err(managedProviderUnavailable(options.provider))
      : checkManagedProviderAvailable(options.provider, options.dataClass);
    if (Result.isError(availability)) {
      throw availability.error;
    }
  }
  const provider = resolveTanStackTextProvider(options);
  const factory = createProviderTextAdapterFactory({ ...options, provider });
  return (modelId) => {
    const target =
      streamContractTargetFor(options, modelId) ??
      panic("A provider with a runtime has a stream contract target");
    const adapter = withProviderFailureOrigin(factory(modelId));
    return withProviderStreamContract(
      typeof target === "string"
        ? withProviderImageInput(adapter, target)
        : withProviderImageInput(
            adapter,
            target.wire,
            factoryDeploymentModel(options, modelId),
          ),
      target,
    );
  };
};

/** The deployment a deployment factory serves as `modelId`. */
const factoryDeploymentModel = (
  options: FactoryDeploymentOptions,
  modelId: string,
): DeploymentModel => {
  const { provider } = options;
  switch (provider) {
    case "azure_foundry":
      return azureFoundryDeploymentModel(
        azureFoundryDeploymentFor(options.azureFoundry, modelId),
      );
    case "openai_compatible":
      return openAICompatibleDeploymentModel(
        openAICompatibleModelFor(options.openAICompatible, modelId),
      );
    case "google":
    case "anthropic":
    case "bedrock":
    case "mistral":
    case "openai":
    case "openrouter":
    case "huggingface":
      return panic("Only a deployment factory serves deployments");
    default:
      provider satisfies never;
      return panic(`Unhandled provider: ${String(provider)}`);
  }
};

const createProviderTextAdapterFactory = (
  options: TanStackModelFactoryOptions & { provider: TanStackTextProvider },
): TanStackTextAdapterFactory => {
  const { provider: supportedProvider, apiKey } = options;

  switch (supportedProvider) {
    case "google": {
      const key = requireCredential(
        supportedProvider,
        apiKey ?? env.GOOGLE_GENERATIVE_AI_API_KEY,
        "GOOGLE_GENERATIVE_AI_API_KEY",
      );
      return (modelId) => createExtendedGeminiAdapter(modelId, key);
    }
    case "anthropic": {
      const key = requireCredential(
        supportedProvider,
        apiKey ?? env.ANTHROPIC_API_KEY,
        "ANTHROPIC_API_KEY",
      );
      return (modelId) =>
        createExtendedAnthropicAdapter({
          modelId,
          apiKey: key,
          anthropicWorkspaceId: options.anthropicWorkspaceId,
        });
    }
    case "bedrock": {
      const key = apiKey ?? env.BEDROCK_API_KEY;
      return (modelId) => createExtendedBedrockAdapter(modelId, key);
    }
    case "openai": {
      const key = requireCredential(
        supportedProvider,
        apiKey ?? env.OPENAI_API_KEY,
        "OPENAI_API_KEY",
      );
      return (modelId) => createExtendedOpenAIAdapter(modelId, key);
    }
    case "openrouter": {
      const managedCredential =
        options.apiKey === undefined
          ? options.managedOpenRouterCredential
          : undefined;
      if (options.apiKey === undefined && managedCredential === undefined) {
        throw managedProviderUnavailable("openrouter");
      }
      const key = requireCredential(
        supportedProvider,
        apiKey ?? managedCredential?.apiKey,
        "OPENROUTER_API_KEY",
      );
      if (options.apiKey !== undefined) {
        return (modelId) =>
          createExtendedOpenRouterAdapter({
            modelId,
            apiKey: key,
            keySource: "byok",
          });
      }
      if (options.openAICompatible !== undefined) {
        return panic("An OpenRouter factory runs no OpenAI-compatible server");
      }
      const credential = managedCredential ?? {
        type: "static" as const,
        apiKey: key,
      };
      return (modelId) =>
        createExtendedOpenRouterAdapter({
          modelId,
          credential,
          keySource: "instance",
          managedAIResidency:
            options.dataClass === "public_corpus"
              ? PROVIDER_DATA_POLICY.public_corpus.managedAIResidency
              : options.managedAIResidency,
        });
    }
    case "mistral": {
      const key = requireCredential(
        supportedProvider,
        apiKey ?? env.MISTRAL_API_KEY,
        "MISTRAL_API_KEY",
      );
      return (modelId) => createExtendedMistralAdapter(modelId, key);
    }
    case "azure_foundry": {
      // A missing key was refused above; the config comes only from a
      // validated one (`factoryExtras`).
      const key = apiKey ?? panic("Azure AI Foundry runs on an org key");
      const config =
        options.azureFoundry ??
        panic("An Azure AI Foundry factory needs its validated config");
      return (modelId) => {
        const { family } = azureFoundryDeploymentFor(config, modelId);
        const runtime = AZURE_FOUNDRY_FAMILY_RUNTIME[family];
        return runtime.createAdapter({
          deployment: modelId,
          apiKey: key,
          baseURL: runtime.baseURL(config.resource),
        });
      };
    }
    case "openai_compatible": {
      const config =
        options.openAICompatible ??
        panic("An OpenAI-compatible factory needs its validated config");
      const fetch = createOpenAICompatibleFetch({
        apiKey: config.apiKey,
        network: config.network,
      });
      return (modelId) =>
        withOpenAICompatibleTextRecovery(
          openaiCompatibleText(modelId, {
            baseURL: config.baseURL,
            // The client requires a key, and without one reads OpenAI's from
            // the process environment. The transport drops the header a
            // keyless server would receive.
            apiKey: config.apiKey ?? OPENAI_COMPATIBLE_KEYLESS,
            fetch,
            ...OPENAI_COMPATIBLE_CLIENT_ISOLATION,
            ...SDK_RETRIES_OFF,
          }),
          openAICompatibleModelFor(config, modelId),
        );
    }
    default: {
      supportedProvider satisfies never;
      return panic(
        `Unhandled supported provider: ${String(supportedProvider)}`,
      );
    }
  }
};

const hasInstanceProviderCredentials = (provider: AIProvider): boolean => {
  if (env.REQUIRE_PERSONAL_AI_KEY) {
    return false;
  }
  if (isMockTextAdapterActive()) {
    return true;
  }

  switch (provider) {
    case "google":
      return !!env.GOOGLE_GENERATIVE_AI_API_KEY;
    case "openrouter":
      // Each request dispatches on its own tier's credential; the boot
      // invariant in env-schema (managedProviderCheckInvariantViolation)
      // provisions every tier an organization can stand on whenever any
      // tier is, so one deployment-wide answer holds for each of them.
      return Object.values(MANAGED_MODEL_TIER).some(
        (tier) =>
          getManagedOpenRouterConfiguration(tier).type !== "unavailable",
      );
    case "openai":
      return !!env.OPENAI_API_KEY;
    case "anthropic":
      return !!env.ANTHROPIC_API_KEY;
    case "bedrock":
      return env.AI_PROVIDER === "bedrock" || !!env.BEDROCK_API_KEY;
    case "mistral":
      return !!env.MISTRAL_API_KEY;
    case "huggingface":
      return !!(env.HUGGINGFACE_API_KEY && env.HUGGINGFACE_BASE_URL);
    case "azure_foundry":
    case "openai_compatible":
      return false;
    default: {
      provider satisfies never;
      return panic(`Unhandled provider: ${String(provider)}`);
    }
  }
};

const resolveProvider = (): AIProvider => {
  if (env.AI_PROVIDER) {
    return env.AI_PROVIDER;
  }
  if (isMockTextAdapterActive()) {
    return "google";
  }

  for (const provider of INSTANCE_PROVIDER_PREFERENCE) {
    if (hasInstanceProviderCredentials(provider)) {
      return provider;
    }
  }

  return panic(
    "No TanStack AI provider configured. Set AI_PROVIDER or provide at " +
      "least one supported provider key.",
  );
};

const hasConfiguredTanStackInstanceProvider = (): boolean => {
  if (env.REQUIRE_PERSONAL_AI_KEY) {
    return false;
  }
  if (!env.AI_PROVIDER) {
    return AI_PROVIDERS.some(
      (provider) =>
        isTanStackAIProviderSupported({ provider }) &&
        hasInstanceProviderCredentials(provider),
    );
  }
  return (
    isTanStackAIProviderSupported({ provider: env.AI_PROVIDER }) &&
    hasInstanceProviderCredentials(env.AI_PROVIDER)
  );
};

export const hasTanStackInstanceProvider = (): boolean =>
  hasConfiguredTanStackInstanceProvider() &&
  (isMockTextAdapterActive() ||
    isManagedProviderAvailable(resolveProvider(), "customer"));

const providerRegion = (
  config: OrgAIProviderConfig,
): DataRegion | undefined => {
  switch (config.provider) {
    case "azure_foundry":
    case "openai_compatible":
    case "huggingface":
      return undefined;
    case "google":
    case "openrouter":
    case "openai":
    case "anthropic":
    case "bedrock":
    case "mistral":
      return normalizeProviderRegion(config.provider, config.region);
    default:
      return panic("Unsupported AI provider configuration");
  }
};

const isDeferredServiceTier = (serviceTier: string): boolean =>
  serviceTier === "flex" || serviceTier === "batch";

export const resolveEffectiveServiceTierForProvider = ({
  provider,
  region,
  serviceTier,
}: {
  provider: AIProvider;
  region?: DataRegion | undefined;
  serviceTier: AIRequestServiceTier;
}): AIRequestServiceTier => {
  if (!isDeferredServiceTier(serviceTier)) {
    return serviceTier;
  }

  const support = resolveTanStackAIProviderSupport({ provider, region });
  // No deployment family offers a deferred tier: `deferred-service-tier` is
  // declared unsupported for every family in `AZURE_FOUNDRY_FAMILIES`, which
  // fails typecheck if a family changes it.
  if (!support.supported || isTanStackDeploymentAIProvider(provider)) {
    return "standard";
  }

  return provider === "google" ||
    provider === "openai" ||
    provider === "openrouter"
    ? serviceTier
    : "standard";
};

const getPrimaryOrgProvider = (config: OrgAIConfig): OrgAIProviderConfig =>
  config.providers.at(0) ?? panic("Org AI config has no configured providers");

const findOrgProviderConfig = (
  config: OrgAIConfig,
  provider: AIProvider,
): OrgAIProviderConfig | undefined =>
  config.providers.find((candidate) => candidate.provider === provider);

const getOrgProviderConfig = (
  config: OrgAIConfig,
  provider: AIProvider,
): OrgAIProviderConfig =>
  findOrgProviderConfig(config, provider) ??
  panic(`Org AI config has no ${provider} provider`);

const byokProviderTaskUnsupportedError = (
  provider: TanStackTextProvider,
  task: ModelTask,
): HandlerError<400> =>
  new HandlerError({
    code: AI_FAILURE_CODES.provider_task_unsupported,
    status: 400,
    message:
      `${provider} is not available for the "${task}" AI task. ` +
      "Choose a provider that supports document input for PDF flows.",
  });

const byokModelTaskUnsupportedError = ({
  provider,
  modelId,
  task,
}: {
  provider: BYOKProvider;
  modelId: string;
  task: ModelTask;
}): HandlerError<400> =>
  new HandlerError({
    status: 400,
    message:
      `${provider} model "${modelId}" is not available for the "${task}" AI task. ` +
      "Choose a model that supports document input for PDF flows.",
  });

export const AZURE_FOUNDRY_NEEDS_VALIDATION_MESSAGE = {
  "deployments-missing":
    "The Azure AI Foundry settings were saved before deployments were " +
    "validated. Open organization AI settings, list the deployments and " +
    "save to validate them.",
  "endpoint-invalid":
    "The saved Azure AI Foundry endpoint is not an Azure OpenAI or Azure AI " +
    "Foundry host. Enter the endpoint again in organization AI settings and " +
    "save to validate it.",
} as const satisfies Record<
  Extract<AzureFoundryConfigState, { status: "needs-validation" }>["reason"],
  string
>;

export const OPENAI_COMPATIBLE_NEEDS_VALIDATION_MESSAGE = {
  "endpoint-not-allowed":
    "The saved OpenAI-compatible endpoint is not allowed on this deployment " +
    "(a private address the operator has not listed, or not HTTPS). Enter " +
    "the endpoint again in organization AI settings and save to validate it.",
} as const satisfies Record<
  Extract<
    OpenAICompatibleConfigState,
    { status: "needs-validation" }
  >["reason"],
  string
>;

/**
 * Why an organization cannot run `modelId` for `task` on its
 * OpenAI-compatible server, or null when it can: the endpoint must still be
 * allowed, the model listed, and the task one the model serves.
 */
const openAICompatibleModelError = ({
  providerConfig,
  modelId,
  task,
}: {
  providerConfig: Extract<
    OrgAIProviderConfig,
    { provider: "openai_compatible" }
  >;
  modelId: string;
  task: ModelTask;
}): HandlerError<400 | 403> | null => {
  const state = openAICompatibleConfigState(
    providerConfig,
    openAICompatibleNetworkPolicy(),
  );
  switch (state.status) {
    case "needs-validation":
      return new HandlerError({
        code: AI_FAILURE_CODES.role_not_configured,
        status: 403,
        message: OPENAI_COMPATIBLE_NEEDS_VALIDATION_MESSAGE[state.reason],
      });
    case "validated": {
      const model = findOpenAICompatibleModel(state, modelId);
      if (model === undefined) {
        return new HandlerError({
          code: AI_FAILURE_CODES.role_not_configured,
          status: 403,
          message:
            `Model "${modelId}" is not one of the models listed for this ` +
            "organization's OpenAI-compatible server.",
        });
      }
      return deploymentServesRole(
        openAICompatibleDeploymentModel(model),
        MODEL_TASK_OVERRIDE_GROUP[task],
      )
        ? null
        : new HandlerError({
            code: AI_FAILURE_CODES.provider_task_unsupported,
            status: 400,
            message:
              `Model "${modelId}" on the OpenAI-compatible server is not ` +
              `available for the "${task}" AI task. Choose a provider whose ` +
              "model reads documents for PDF flows.",
          });
    }
    default:
      state satisfies never;
      return panic("Unhandled OpenAI-compatible config state");
  }
};

/**
 * Why an organization cannot run `modelId` for `task` on a deployment
 * provider, or null when it can (and for catalog providers, whose models the
 * catalog checks). Only deployments that answered when the config was saved
 * may run, and only for a task their declaration serves
 * (`deploymentServesRole`).
 */
const orgDeploymentModelError = ({
  providerConfig,
  modelId,
  task,
}: {
  providerConfig: OrgAIProviderConfig;
  modelId: string;
  task: ModelTask;
}): HandlerError<400 | 403> | null => {
  if (providerConfig.provider === "openai_compatible") {
    return openAICompatibleModelError({ providerConfig, modelId, task });
  }
  if (providerConfig.provider !== "azure_foundry") {
    return null;
  }
  const state = azureFoundryConfigState(providerConfig);
  switch (state.status) {
    case "needs-validation":
      return new HandlerError({
        code: AI_FAILURE_CODES.role_not_configured,
        status: 403,
        message: AZURE_FOUNDRY_NEEDS_VALIDATION_MESSAGE[state.reason],
      });
    case "validated": {
      const deployment = findAzureFoundryDeployment(state, modelId);
      if (deployment === undefined) {
        return new HandlerError({
          code: AI_FAILURE_CODES.role_not_configured,
          status: 403,
          message:
            `Azure AI Foundry deployment "${modelId}" is not one of this ` +
            "organization's validated deployments.",
        });
      }
      return deploymentServesRole(
        azureFoundryDeploymentModel(deployment),
        MODEL_TASK_OVERRIDE_GROUP[task],
      )
        ? null
        : new HandlerError({
            code: AI_FAILURE_CODES.provider_task_unsupported,
            status: 400,
            message:
              `Azure AI Foundry deployment "${modelId}" is not available ` +
              `for the "${task}" AI task. Choose a deployment whose model ` +
              "reads documents for PDF flows.",
          });
    }
    default:
      state satisfies never;
      return panic("Unhandled Azure AI Foundry deployment state");
  }
};

const assertOrgDeploymentModel = (options: {
  providerConfig: OrgAIProviderConfig;
  modelId: string;
  task: ModelTask;
}): void => {
  const error = orgDeploymentModelError(options);
  if (error !== null) {
    throw error;
  }
};

/**
 * Whether an organization may pick `modelId` on a configured provider for a
 * task: a catalog model the task accepts, or one of the provider's validated
 * deployments when the provider runs the task at all.
 */
export const isAllowedOrgModelForTask = ({
  providerConfig,
  modelId,
  task,
}: {
  providerConfig: OrgAIProviderConfig;
  modelId: string;
  task: ModelTask;
}): boolean => {
  const { provider } = providerConfig;
  if (isTanStackDeploymentAIProvider(provider)) {
    return (
      supportsTanStackProviderTask(provider, task) &&
      orgDeploymentModelError({ providerConfig, modelId, task }) === null
    );
  }
  return isAllowedBYOKModelForTask({ provider, modelId, task });
};

const supportsTanStackProviderTask = (
  provider: TanStackTextProvider,
  task: ModelTask,
): boolean => {
  // Which deployments serve a task is each deployment's family's
  // declaration, checked with the organization's config
  // (`orgDeploymentModelError`).
  if (isTanStackDeploymentAIProvider(provider)) {
    return true;
  }
  return (
    isBYOKProvider(provider) &&
    isBYOKProviderRoleSupported({
      provider,
      role: MODEL_TASK_OVERRIDE_GROUP[task],
    })
  );
};

const assertTanStackProviderTaskSupport = (
  provider: TanStackTextProvider,
  task: ModelTask,
): void => {
  if (supportsTanStackProviderTask(provider, task)) {
    return;
  }

  throw byokProviderTaskUnsupportedError(provider, task);
};

const assertTanStackBYOKModelTaskSupport = ({
  provider,
  modelId,
  task,
}: {
  provider: TanStackTextProvider;
  modelId: string;
  task: ModelTask;
}): void => {
  if (isTanStackDeploymentAIProvider(provider)) {
    // Which deployments may run is the organization's config, checked with
    // it (`assertOrgDeploymentModel`); the task check is the provider's.
    return;
  }
  if (!isBYOKProvider(provider)) {
    panic("Unsupported TanStack AI task provider.");
  }

  if (
    isBYOKModelRoleSupported({
      provider,
      modelId,
      role: MODEL_TASK_OVERRIDE_GROUP[task],
    })
  ) {
    return;
  }

  throw byokModelTaskUnsupportedError({ provider, modelId, task });
};

export const requireTanStackAIAvailableForTask = ({
  configStatus,
  orgConfig,
  task,
  dataClass,
}: {
  dataClass: AIDataClass;
  configStatus: OrgAIConfigStatus;
  orgConfig: OrgAIConfig | null;
  task: ModelTask;
}): Result<void, HandlerError> => {
  // A stored config that did not decrypt, or an org barred from the instance
  // provider, is not the same as no config: the null below would otherwise
  // resolve to the instance provider and meter the work there.
  const statusError = orgAIConfigStatusError(configStatus);
  if (statusError) {
    return Result.err(statusError);
  }

  if (!orgConfig) {
    if (!hasConfiguredTanStackInstanceProvider()) {
      return Result.err(byokRoleNotConfiguredError(task));
    }

    const activeProvider = getActiveProvider();
    if (
      !isMockTextAdapterActive() &&
      !isManagedProviderAvailable(activeProvider, dataClass)
    ) {
      return Result.err(managedProviderUnavailable(activeProvider));
    }
    const provider = resolveTanStackTextProvider({ provider: activeProvider });
    if (!supportsTanStackProviderTask(provider, task)) {
      if (isBYOKProvider(provider)) {
        return Result.err(byokProviderTaskUnsupportedError(provider, task));
      }
      return panic("Unsupported TanStack AI task provider.");
    }

    return Result.ok(undefined);
  }

  const selection = resolveOrgAIModelForTask(orgConfig, task);
  if (selection === null) {
    return Result.err(byokRoleNotConfiguredError(task));
  }
  const providerConfig = getOrgProviderConfig(orgConfig, selection.provider);
  const support = resolveTanStackAIProviderSupport({
    provider: providerConfig.provider,
    region: providerRegion(providerConfig),
  });

  if (support.supported) {
    const provider = resolveTanStackTextProvider({
      provider: providerConfig.provider,
      region: providerRegion(providerConfig),
    });
    if (!supportsTanStackProviderTask(provider, task)) {
      return Result.err(byokProviderTaskUnsupportedError(provider, task));
    }
    const deploymentError = orgDeploymentModelError({
      providerConfig,
      modelId: selection.modelId,
      task,
    });
    if (deploymentError !== null) {
      return Result.err(deploymentError);
    }
    if (
      isBYOKProvider(providerConfig.provider) &&
      !isBYOKModelRoleSupported({
        provider: providerConfig.provider,
        modelId: selection.modelId,
        role: MODEL_TASK_OVERRIDE_GROUP[task],
      })
    ) {
      return Result.err(
        byokModelTaskUnsupportedError({
          provider: providerConfig.provider,
          modelId: selection.modelId,
          task,
        }),
      );
    }
    return Result.ok(undefined);
  }

  return Result.err(
    new HandlerError({
      status: 400,
      message: support.message,
    }),
  );
};

export const isDeferredServiceTierAvailableForTask = (
  task: ModelTask,
  orgConfig: OrgAIConfig | null | undefined,
): boolean => {
  if (orgConfig) {
    const selection = resolveOrgAIModelForTask(orgConfig, task);
    if (selection === null) {
      return false;
    }
    const providerConfig = getOrgProviderConfig(orgConfig, selection.provider);
    const region = providerRegion(providerConfig);
    return (
      resolveEffectiveServiceTierForProvider({
        provider: providerConfig.provider,
        region,
        serviceTier: "flex",
      }) === "flex"
    );
  }

  if (!hasTanStackInstanceProvider()) {
    return false;
  }

  return (
    resolveEffectiveServiceTierForProvider({
      provider: getActiveProvider(),
      serviceTier: "flex",
    }) === "flex"
  );
};

export const validateTanStackDevModelOverride = (
  modelId: string,
  orgConfig: OrgAIConfig | null,
): Result<void, HandlerError<400>> => {
  const override = decodeModelOverride(modelId);
  if (!override.provider) {
    return Result.ok(undefined);
  }

  const support = resolveTanStackAIProviderSupport({
    provider: override.provider,
  });
  if (!support.supported) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: support.message,
      }),
    );
  }

  if (orgConfig) {
    if (findOrgProviderConfig(orgConfig, override.provider)) {
      return Result.ok(undefined);
    }
    return Result.err(
      new HandlerError({
        status: 400,
        message:
          `Dev model override provider "${override.provider}" is not ` +
          "configured for this organization.",
      }),
    );
  }

  if (hasInstanceProviderCredentials(override.provider)) {
    return Result.ok(undefined);
  }
  return Result.err(
    new HandlerError({
      status: 400,
      message:
        `Dev model override provider "${override.provider}" is not ` +
        "configured for this deployment.",
    }),
  );
};

const byokCache = new Map<string, TanStackTextAdapterFactory>();

/** Drop reconstructible provider adapters when the runtime reports memory pressure. */
export const clearByokAdapterCache = () => {
  const evictedEntries = byokCache.size;
  byokCache.clear();
  return evictedEntries;
};

const byokCacheKey = (config: OrgAIProviderConfig): string => {
  const hasher = createSha256();
  hasher.update(config.provider);
  hasher.update(config.apiKey ?? "");
  switch (config.provider) {
    case "azure_foundry":
      // The factory picks each deployment's adapter by its family, so a
      // re-validated deployment list is a different factory.
      hasher.update(config.baseURL);
      if (config.deployments !== undefined) {
        hasher.update(JSON.stringify(config.deployments));
      }
      break;
    case "openai_compatible":
      // The factory reads each model's declaration, so a changed list is a
      // different factory.
      hasher.update(config.baseURL);
      hasher.update(JSON.stringify(config.models));
      break;
    case "huggingface":
      hasher.update(config.baseURL);
      break;
    case "anthropic":
      hasher.update(config.anthropicWorkspaceId ?? "");
      hasher.update(providerRegion(config) ?? "global");
      break;
    case "google":
    case "openrouter":
    case "openai":
    case "bedrock":
    case "mistral":
      hasher.update(providerRegion(config) ?? "global");
      break;
    default: {
      config satisfies never;
      return panic("Unsupported BYOK provider configuration");
    }
  }
  const hash = hasher.digest("hex").slice(0, 16);
  return `${config.provider}:${hash}`;
};

const factoryExtras = (
  config: Exclude<OrgAIProviderConfig, { provider: "openai_compatible" }>,
): Pick<
  TanStackModelFactoryOptions,
  "region" | "anthropicWorkspaceId" | "azureFoundry"
> => {
  switch (config.provider) {
    case "azure_foundry": {
      // Resolution refuses a config that is not validated
      // (`orgDeploymentModelError`) before it asks for a factory.
      const state = azureFoundryConfigState(config);
      return state.status === "validated"
        ? {
            azureFoundry: {
              resource: state.resource,
              deployments: state.deployments,
            },
          }
        : panic("An Azure AI Foundry factory needs a validated config");
    }
    case "huggingface":
      return {};
    case "anthropic":
      return {
        region: providerRegion(config),
        anthropicWorkspaceId: config.anthropicWorkspaceId,
      };
    case "google":
    case "openrouter":
    case "openai":
    case "bedrock":
    case "mistral":
      return { region: providerRegion(config) };
    default:
      return panic("Unsupported AI provider configuration");
  }
};

/** The factory options an organization's provider config runs with. */
const orgFactoryOptions = (
  config: OrgAIProviderConfig,
): TanStackModelFactoryOptions => {
  if (config.provider !== "openai_compatible") {
    return {
      provider: config.provider,
      apiKey: config.apiKey,
      dataClass: "customer",
      ...factoryExtras(config),
    };
  }
  // Resolution refuses a config whose endpoint is no longer allowed
  // (`orgDeploymentModelError`) before it asks for a factory.
  const network = openAICompatibleNetworkPolicy();
  const state = openAICompatibleConfigState(config, network);
  return state.status === "validated"
    ? {
        provider: config.provider,
        dataClass: "customer",
        openAICompatible: {
          baseURL: state.baseURL,
          apiKey: config.apiKey,
          models: state.models,
          network,
        },
      }
    : panic("An OpenAI-compatible factory needs an allowed endpoint");
};

const getCachedFactory = (
  config: OrgAIProviderConfig,
): TanStackTextAdapterFactory => {
  // The mock decision is part of the key: a cached mock factory must not keep
  // answering once the mock mode no longer applies to this key.
  const answeredBy = mockAnswersRequest({
    organizationKey: config.apiKey !== "",
  })
    ? "mock"
    : "provider";
  const key = `${byokCacheKey(config)}:${answeredBy}`;
  const cached = byokCache.get(key);
  if (cached) {
    return cached;
  }

  if (byokCache.size >= BYOK_CACHE_MAX) {
    const oldest = byokCache.keys().next().value;
    if (oldest !== undefined) {
      byokCache.delete(oldest);
    }
  }

  const factory = createTanStackTextAdapterFactory(orgFactoryOptions(config));
  byokCache.set(key, factory);
  return factory;
};

/**
 * The single instance-level provider this deployment resolves to (env
 * `AI_PROVIDER` or the first credentialed provider in
 * `INSTANCE_PROVIDER_PREFERENCE`). Exported for callers that need to
 * validate a selection against the active instance provider when no
 * org BYOK config exists (e.g. per-thread chat model selection).
 */
export const getActiveProvider = (): AIProvider => resolveProvider();

const getInstanceFactory = (
  policy: AIRequestPolicy & {
    managedOpenRouterCredential?: ManagedOpenRouterCredential | undefined;
  },
): TanStackTextAdapterFactory =>
  createTanStackTextAdapterFactory({
    provider: getActiveProvider(),
    ...policy,
  });

// One setting per role that owns a task. A role that inherits its task
// (browse) has none: it runs on that task's instance model.
const MODEL_OVERRIDES = {
  fast: env.AI_MODEL_FAST,
  chat: env.AI_MODEL_CHAT,
  reasoning: env.AI_MODEL_REASONING,
  pdf: env.AI_MODEL_PDF,
} satisfies Record<
  (typeof MODEL_TASK_OVERRIDE_GROUP)[ModelTask],
  string | undefined
>;

/** The fast tier serves every task with the short-text model. */
const managedModelTask = (
  task: ModelTask,
  modelTier: ManagedModelTier,
): ModelTask => {
  switch (modelTier) {
    case MANAGED_MODEL_TIER.standard:
      return task;
    case MANAGED_MODEL_TIER.fast:
      return "short-text";
    default:
      modelTier satisfies never;
      return panic("Unhandled managed model tier");
  }
};

const instanceModelIdForTask = ({
  provider,
  task,
  modelTier,
}: {
  provider: AIProvider;
  task: ModelTask;
  modelTier: ManagedModelTier;
}): string => {
  const servingTask = managedModelTask(task, modelTier);
  const override = MODEL_OVERRIDES[MODEL_TASK_OVERRIDE_GROUP[servingTask]];
  // A deployment setting naming a retired model runs on its successor.
  const modelId =
    override === undefined
      ? resolveDefaultModel({ task: servingTask, orgProviders: [provider] })
          ?.modelId
      : resolveCurrentBYOKModelId({ provider, modelId: override });
  if (modelId === undefined) {
    return panic("Supported instance task has no catalog default");
  }
  return modelId;
};

const GOOGLE_SAFETY_SETTINGS_BASELINE = [
  {
    category: HarmCategory.HARM_CATEGORY_HARASSMENT,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
  {
    category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
  {
    category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
  {
    category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
] as const satisfies NonNullable<GeminiTextProviderOptions["safetySettings"]>;

/**
 * `{ temperature: 0 }` only when the catalog policy says to emit it.
 * Models that reject, deprecate, or ignore the parameter, plus unknown
 * model IDs, get nothing and run on provider defaults. This is the sole
 * temperature emission point for task defaults.
 */
const deterministicSamplingForModel = (
  modelId: string,
  seed: ModelDefaultCandidate,
): { temperature: 0 } | Record<never, never> => {
  const emit =
    modelId === seed.modelId
      ? seed.mode.temperaturePolicy === "emit"
      : shouldEmitTemperature(modelId);
  return emit ? { temperature: 0 } : {};
};

const anthropicThinkingForModel = (
  modelId: string,
): StellaAnthropicThinking => {
  const capability = getModelReasoningCapabilities(modelId);
  if (capability === null || capability.anthropicThinking === "none") {
    return { type: "disabled" };
  }
  if (capability.anthropicThinking === "adaptive") {
    return { type: "adaptive" };
  }
  return {
    type: "enabled",
    budget_tokens: ANTHROPIC_LEGACY_THINKING_BUDGET_TOKENS,
  };
};

type TanStackModelOptionsForTaskInput<TProvider extends TanStackTextProvider> =
  {
    task: ModelTask;
    provider: TProvider;
    modelId: string;
    organizationId: SafeId<"organization"> | null;
    reasoningEffort?: ReasoningEffort | undefined;
    useTaskReasoningDefault?: boolean | undefined;
  };

const GOOGLE_THINKING_LEVEL_BY_EFFORT = {
  none: "MINIMAL",
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "HIGH",
  max: "HIGH",
} as const satisfies Record<ReasoningEffort, GoogleThinkingLevel>;

// Capability-based constructor of the ResolvedGoogleThinkingLevel brand; the
// input effort is already capability-checked, the mapping is
// exhaustive over the effort ladder, and the parse revalidates it.
const googleThinkingLevelForEffort = (
  effort: ResolvedReasoningEffort,
): ResolvedGoogleThinkingLevel => {
  const requested: ReasoningEffort = effort;
  return v.parse(
    resolvedGoogleThinkingLevelSchema,
    GOOGLE_THINKING_LEVEL_BY_EFFORT[requested],
  );
};

const tanStackGoogleModelOptionsForTask = ({
  task,
  modelId,
  reasoningEffort,
  useTaskReasoningDefault = true,
}: TanStackModelOptionsForTaskInput<"google">): StellaGeminiTextProviderOptions => {
  // Explicit selections clamp the preference to the selected model.
  // Defaults carry the reviewed wire level beside the original preference.
  // Unknown models (env overrides, custom IDs) get no thinkingConfig
  // at all — the provider default is the only universally safe choice.
  const requested =
    reasoningEffort ??
    (useTaskReasoningDefault
      ? MODEL_DEFAULTS_LEDGER[task].google.candidate.mode.requestedEffort
      : undefined);
  const effort =
    requested === undefined
      ? null
      : resolveReasoningEffort({ modelId, requested });
  return {
    ...deterministicSamplingForModel(
      modelId,
      MODEL_DEFAULTS_LEDGER[task].google.candidate,
    ),
    ...(effort === null
      ? {}
      : {
          thinkingConfig: {
            thinkingLevel:
              modelId ===
                MODEL_DEFAULTS_LEDGER[task].google.candidate.modelId &&
              useTaskReasoningDefault &&
              reasoningEffort === undefined
                ? v.parse(
                    resolvedGoogleThinkingLevelSchema,
                    MODEL_DEFAULTS_LEDGER[task].google.candidate.mode
                      .thinkingLevel,
                  )
                : googleThinkingLevelForEffort(effort),
            includeThoughts: false,
          },
        }),
    safetySettings: GOOGLE_SAFETY_SETTINGS_BASELINE,
  };
};

const tanStackAnthropicModelOptionsForTask = ({
  task,
  modelId,
  reasoningEffort,
}: TanStackModelOptionsForTaskInput<"anthropic">): StellaAnthropicTextProviderOptions => {
  if (reasoningEffort !== undefined) {
    const effort = resolveReasoningEffort({
      modelId,
      requested: reasoningEffort,
    });
    if (effort === "none") {
      return { thinking: { type: "disabled" } };
    }
    if (effort !== null && isAnthropicReasoningEffort(effort)) {
      return {
        thinking: anthropicThinkingForModel(modelId),
        output_config: { effort },
      };
    }
  }
  const seed = MODEL_DEFAULTS_LEDGER[task].anthropic.candidate;
  if (seed.mode.type === "anthropic-thinking") {
    return {
      thinking:
        modelId === seed.modelId
          ? seed.mode.thinking
          : anthropicThinkingForModel(modelId),
    };
  }

  return deterministicSamplingForModel(
    modelId,
    MODEL_DEFAULTS_LEDGER[task].anthropic.candidate,
  );
};

const tanStackOpenAIModelOptionsForTask = ({
  task,
  modelId,
  reasoningEffort,
}: TanStackModelOptionsForTaskInput<"openai">): StellaOpenAITextProviderOptions => {
  const capability = getModelReasoningCapabilities(modelId);
  const replayOptions: StellaOpenAITextProviderOptions = {
    include: capability?.openAIIncludeEncryptedContent
      ? ["reasoning.encrypted_content"]
      : [],
    ...(capability?.openAIStore === false ? { store: false } : {}),
  };
  const mode = MODEL_DEFAULTS_LEDGER[task].openai.candidate.mode;
  if (mode.type === "provider-default" && reasoningEffort === undefined) {
    return {
      ...deterministicSamplingForModel(
        modelId,
        MODEL_DEFAULTS_LEDGER[task].openai.candidate,
      ),
      ...replayOptions,
    };
  }
  const effort = resolveReasoningEffort({
    modelId,
    requested:
      reasoningEffort ??
      (mode.type === "reasoning-effort" ? mode.effort : "medium"),
  });
  return {
    ...replayOptions,
    ...(effort === null ? {} : { reasoning: { effort } }),
  };
};

const tanStackOpenRouterModelOptionsForTask = ({
  task,
  modelId,
  reasoningEffort,
}: TanStackModelOptionsForTaskInput<"openrouter">): StellaOpenRouterTextModelOptions => {
  const mode = MODEL_DEFAULTS_LEDGER[task].openrouter.candidate.mode;
  const requested =
    reasoningEffort ?? (mode.type === "reasoning-effort" ? mode.effort : null);
  const effort =
    requested === null ? null : resolveReasoningEffort({ modelId, requested });
  return {
    ...deterministicSamplingForModel(
      modelId,
      MODEL_DEFAULTS_LEDGER[task].openrouter.candidate,
    ),
    ...(effort === null ? {} : { reasoning: { effort } }),
  };
};

const tanStackMistralModelOptionsForTask = (
  modelId: string,
  task: ModelTask,
): MistralTextProviderOptions => {
  const seed = resolveDefaultModel({ task, orgProviders: ["mistral"] });
  if (seed === null) {
    return panic("Unsupported Mistral task mode");
  }
  return deterministicSamplingForModel(modelId, seed);
};

const tanStackBedrockModelOptionsForTask = (
  modelId: string,
  task: ModelTask,
): BedrockConverseProviderOptions =>
  deterministicSamplingForModel(
    modelId,
    MODEL_DEFAULTS_LEDGER[task].bedrock.candidate,
  );

export function tanStackModelOptionsForTask(
  input: TanStackModelOptionsForTaskInput<"google">,
): StellaGeminiTextProviderOptions;
export function tanStackModelOptionsForTask(
  input: TanStackModelOptionsForTaskInput<"anthropic">,
): StellaAnthropicTextProviderOptions;
export function tanStackModelOptionsForTask(
  input: TanStackModelOptionsForTaskInput<"bedrock">,
): BedrockConverseProviderOptions;
export function tanStackModelOptionsForTask(
  input: TanStackModelOptionsForTaskInput<"mistral">,
): MistralTextProviderOptions;
export function tanStackModelOptionsForTask(
  input: TanStackModelOptionsForTaskInput<"openai">,
): StellaOpenAITextProviderOptions;
export function tanStackModelOptionsForTask(
  input: TanStackModelOptionsForTaskInput<"openrouter">,
): StellaOpenRouterTextModelOptions;
// General form for callers iterating over the provider union (e.g.
// the capability invariant test); the literal-provider overloads
// above stay the precise path for single-provider call sites.
export function tanStackModelOptionsForTask(
  input: TanStackModelOptionsForTaskInput<TanStackAIProvider>,
): TanStackModelOptions;
export function tanStackModelOptionsForTask(
  input: TanStackModelOptionsForTaskInput<TanStackAIProvider>,
): TanStackModelOptions {
  const { provider } = input;
  switch (provider) {
    case "google":
      return tanStackGoogleModelOptionsForTask({
        task: input.task,
        provider,
        modelId: input.modelId,
        organizationId: input.organizationId,
        reasoningEffort: input.reasoningEffort,
        useTaskReasoningDefault: input.useTaskReasoningDefault,
      });
    case "anthropic":
      return tanStackAnthropicModelOptionsForTask({
        task: input.task,
        provider,
        modelId: input.modelId,
        organizationId: input.organizationId,
        reasoningEffort: input.reasoningEffort,
      });
    case "bedrock":
      return tanStackBedrockModelOptionsForTask(input.modelId, input.task);
    case "mistral":
      return tanStackMistralModelOptionsForTask(input.modelId, input.task);
    case "openai":
      return tanStackOpenAIModelOptionsForTask({
        task: input.task,
        provider,
        modelId: input.modelId,
        organizationId: input.organizationId,
        reasoningEffort: input.reasoningEffort,
      });
    case "openrouter":
      return tanStackOpenRouterModelOptionsForTask({
        task: input.task,
        provider,
        modelId: input.modelId,
        organizationId: input.organizationId,
        reasoningEffort: input.reasoningEffort,
      });
    default: {
      provider satisfies never;
      return panic(`Unhandled provider: ${String(provider)}`);
    }
  }
}

type AzureFoundryModelOptionsInput = {
  task: ModelTask;
  deployment: AzureFoundryDeploymentModel;
  organizationId: SafeId<"organization"> | null;
  reasoningEffort?: ReasoningEffort | undefined;
};

/**
 * An Azure OpenAI deployment's options. Reasoning effort and temperature are
 * per-model capabilities (`AZURE_FOUNDRY_FAMILIES.openai`): a deployment of a
 * catalogued model gets what the OpenAI catalog sets for that model, without
 * the reasoning replay options (no deployment replays reasoning); any other
 * deployment gets neither. Nothing is stored on the resource.
 */
const tanStackAzureOpenAIModelOptionsForTask = ({
  task,
  deployment: { catalogModelId },
  organizationId,
  reasoningEffort,
}: AzureFoundryModelOptionsInput): StellaAzureFoundryOpenAITextProviderOptions => {
  if (catalogModelId === undefined) {
    return { store: false };
  }
  const { reasoning, temperature } = tanStackOpenAIModelOptionsForTask({
    task,
    provider: "openai",
    modelId: catalogModelId,
    organizationId,
    reasoningEffort,
  });
  return {
    store: false,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(temperature === undefined ? {} : { temperature }),
  };
};

/**
 * A Claude deployment's options: what the Anthropic catalog sets for its
 * underlying model when stella knows it (thinking, effort, temperature), and
 * nothing otherwise, which leaves the deployment at its defaults.
 */
const tanStackAzureAnthropicModelOptionsForTask = ({
  task,
  deployment: { catalogModelId },
  organizationId,
  reasoningEffort,
}: AzureFoundryModelOptionsInput): StellaAnthropicTextProviderOptions =>
  catalogModelId === undefined
    ? {}
    : tanStackAnthropicModelOptionsForTask({
        task,
        provider: "anthropic",
        modelId: catalogModelId,
        organizationId,
        reasoningEffort,
      });

const byokRoleNotConfiguredError = (task: ModelTask): HandlerError =>
  new HandlerError({
    code: AI_FAILURE_CODES.role_not_configured,
    status: 403,
    message:
      `AI is not available for the "${task}" task on this deployment. ` +
      "Configure an organization-wide AI key (or include this task in " +
      "the BYOK override list) in organization settings.",
  });

type BuildResolvedTextModelBase<TProvider extends TanStackAIProvider> = {
  adapter: AnyTextAdapter;
  keySource: "byok" | "instance";
  modelId: string;
  organizationId: SafeId<"organization"> | null;
  provider: TProvider;
  region?: DataRegion | undefined;
  task: ModelTask;
};

type BuildResolvedTextModelWithOptions<TProvider extends TanStackAIProvider> =
  BuildResolvedTextModelBase<TProvider> & {
    modelOptions: TanStackModelOptions<TProvider>;
  };

const buildResolvedTextModelWithOptions = <
  TProvider extends TanStackAIProvider,
>({
  adapter,
  keySource,
  modelId,
  modelOptions,
  provider,
  region,
}: BuildResolvedTextModelWithOptions<TProvider>): ResolvedTanStackTextModelForProvider<TProvider> => ({
  adapter,
  keySource,
  provider,
  modelId,
  modelOptions,
  ...(region === undefined ? {} : { region }),
});

/** The effort a call asks for and the one it falls back to. */
type ReasoningEffortChoice = {
  reasoningEffort?: ReasoningEffort | undefined;
  /** Used where neither `reasoningEffort` nor the task's mode sets one. */
  reasoningEffortDefault?: ReasoningEffort | undefined;
};

const chosenReasoningEffort = ({
  provider,
  reasoningEffort,
  reasoningEffortDefault,
  task,
  useTaskReasoningDefault = true,
}: ReasoningEffortChoice & {
  provider: TanStackTextProvider;
  task: ModelTask;
  useTaskReasoningDefault?: boolean | undefined;
}): ReasoningEffort | undefined => {
  if (reasoningEffort !== undefined) {
    return reasoningEffort;
  }
  const entry = MODEL_DEFAULTS_LEDGER[task][provider];
  if (entry.kind !== "candidate") {
    return undefined;
  }
  // A Google model someone chose does not take the task's thinking level.
  const { type } = entry.candidate.mode;
  const leftToProvider =
    type === "provider-default" ||
    (type === "google-thinking" && !useTaskReasoningDefault);
  return leftToProvider ? reasoningEffortDefault : undefined;
};

const buildResolvedTextModel = ({
  adapter,
  keySource,
  modelId,
  organizationId,
  provider,
  region,
  task,
  useTaskReasoningDefault = true,
  ...effort
}: {
  adapter: AnyTextAdapter;
  keySource: "byok" | "instance";
  modelId: string;
  organizationId: SafeId<"organization"> | null;
  provider: TanStackTextProvider;
  region?: DataRegion | undefined;
  task: ModelTask;
  useTaskReasoningDefault?: boolean | undefined;
} & ReasoningEffortChoice): ResolvedTanStackTextModel => {
  const reasoningEffort = chosenReasoningEffort({
    ...effort,
    provider,
    task,
    useTaskReasoningDefault,
  });
  switch (provider) {
    case "google":
      return buildResolvedTextModelWithOptions({
        adapter,
        keySource,
        provider,
        modelId,
        organizationId,
        modelOptions: tanStackGoogleModelOptionsForTask({
          task,
          provider,
          modelId,
          organizationId,
          reasoningEffort,
          useTaskReasoningDefault,
        }),
        ...(region === undefined ? {} : { region }),
        task,
      });
    case "anthropic":
      return buildResolvedTextModelWithOptions({
        adapter,
        keySource,
        provider,
        modelId,
        organizationId,
        modelOptions: tanStackAnthropicModelOptionsForTask({
          task,
          provider,
          modelId,
          organizationId,
          reasoningEffort,
        }),
        ...(region === undefined ? {} : { region }),
        task,
      });
    case "bedrock":
      return buildResolvedTextModelWithOptions({
        adapter,
        keySource,
        provider,
        modelId,
        organizationId,
        modelOptions: tanStackBedrockModelOptionsForTask(modelId, task),
        ...(region === undefined ? {} : { region }),
        task,
      });
    case "mistral":
      return buildResolvedTextModelWithOptions({
        adapter,
        keySource,
        provider,
        modelId,
        organizationId,
        modelOptions: tanStackMistralModelOptionsForTask(modelId, task),
        ...(region === undefined ? {} : { region }),
        task,
      });
    case "openai":
      return buildResolvedTextModelWithOptions({
        adapter,
        keySource,
        provider,
        modelId,
        organizationId,
        modelOptions: tanStackOpenAIModelOptionsForTask({
          task,
          provider,
          modelId,
          organizationId,
          reasoningEffort,
        }),
        ...(region === undefined ? {} : { region }),
        task,
      });
    case "openrouter":
      return buildResolvedTextModelWithOptions({
        adapter,
        keySource,
        provider,
        modelId,
        organizationId,
        modelOptions: tanStackOpenRouterModelOptionsForTask({
          task,
          provider,
          modelId,
          organizationId,
          reasoningEffort,
        }),
        ...(region === undefined ? {} : { region }),
        task,
      });
    case "azure_foundry":
    case "openai_compatible":
      // A deployment provider has no instance factory (it refuses without an
      // organization config), and organization deployments resolve through
      // `buildResolvedDeploymentTextModel`.
      return panic("A deployment resolves with its validated deployment");
    default: {
      provider satisfies never;
      return panic(`Unhandled provider: ${String(provider)}`);
    }
  }
};

/**
 * An organization's deployment as a resolved model: the request names the
 * deployment, and its declaration decides the options and how its
 * capabilities are read. A model on an OpenAI-compatible server starts from
 * the server's defaults.
 */
const buildResolvedDeploymentTextModel = ({
  adapter,
  deployment: model,
  modelId,
  organizationId,
  task,
  ...effort
}: {
  adapter: AnyTextAdapter;
  deployment: DeploymentModel;
  modelId: string;
  organizationId: SafeId<"organization"> | null;
  task: ModelTask;
} & ReasoningEffortChoice): ResolvedTanStackTextModel => {
  switch (model.provider) {
    case "azure_foundry":
      return buildResolvedAzureFoundryTextModel({
        adapter,
        model,
        modelId,
        organizationId,
        task,
        ...effort,
      });
    case "openai_compatible":
      return {
        adapter,
        keySource: "byok",
        provider: "openai_compatible",
        deployment: model,
        modelId,
        modelOptions: {},
      };
    default:
      model satisfies never;
      return panic("Unhandled deployment provider");
  }
};

const buildResolvedAzureFoundryTextModel = ({
  adapter,
  model,
  modelId,
  organizationId,
  task,
  ...effort
}: {
  adapter: AnyTextAdapter;
  model: AzureFoundryDeploymentModel;
  modelId: string;
  organizationId: SafeId<"organization"> | null;
  task: ModelTask;
} & ReasoningEffortChoice): ResolvedTanStackTextModel => {
  const input = {
    task,
    deployment: model,
    organizationId,
    reasoningEffort: chosenReasoningEffort({
      ...effort,
      provider: model.family,
      task,
    }),
  };
  switch (model.family) {
    case "openai":
      return {
        adapter,
        keySource: "byok",
        provider: "azure_foundry",
        deploymentFamily: model.family,
        deployment: model,
        modelId,
        modelOptions: tanStackAzureOpenAIModelOptionsForTask(input),
      };
    case "anthropic":
      return {
        adapter,
        keySource: "byok",
        provider: "azure_foundry",
        deploymentFamily: model.family,
        deployment: model,
        modelId,
        modelOptions: tanStackAzureAnthropicModelOptionsForTask(input),
      };
    default:
      model.family satisfies never;
      return panic("Unhandled Azure AI Foundry model family");
  }
};

const resolveByokTextModel = ({
  task,
  providerConfig,
  modelId,
  organizationId,
  reasoningEffort,
  reasoningEffortDefault,
  useTaskReasoningDefault,
}: {
  task: ModelTask;
  providerConfig: OrgAIProviderConfig;
  modelId: string;
  organizationId: SafeId<"organization"> | null;
  useTaskReasoningDefault?: boolean | undefined;
} & ReasoningEffortChoice): ResolvedTanStackTextModel => {
  const region = providerRegion(providerConfig);
  const provider = resolveTanStackTextProvider({
    provider: providerConfig.provider,
    region,
  });
  assertTanStackProviderTaskSupport(provider, task);
  assertTanStackBYOKModelTaskSupport({ provider, modelId, task });
  assertOrgDeploymentModel({ providerConfig, modelId, task });

  const factory = getCachedFactory(providerConfig);
  const deployment = providerDeploymentModel(providerConfig, modelId);
  const resolved = isTanStackDeploymentAIProvider(providerConfig.provider)
    ? buildResolvedDeploymentTextModel({
        adapter: factory(modelId),
        deployment:
          deployment ?? panic("A resolved deployment is a validated one"),
        modelId,
        organizationId,
        reasoningEffort,
        reasoningEffortDefault,
        task,
      })
    : buildResolvedTextModel({
        adapter: factory(modelId),
        keySource: "byok",
        provider,
        modelId,
        region,
        task,
        organizationId,
        reasoningEffort,
        reasoningEffortDefault,
        useTaskReasoningDefault,
      });
  registerProviderDiagnosticCredentials(
    resolved,
    providerConfig.apiKey === undefined ? [] : [providerConfig.apiKey],
  );
  return resolved;
};

/**
 * Instance-key dispatch requires a published catalog rate for the
 * model: consumption accounting cannot price a turn for an id outside
 * the rate table, so an unrated id (a retired selection pinned in an
 * old thread, a dev override, a prompted subagent override) is refused
 * before any provider call instead of being settled at a guessed
 * default afterwards. BYOK dispatch is exempt: the organization's own
 * key pays and accounting records zero consumption.
 */
const assertInstanceModelRated = (modelId: string): void => {
  if (getModelRate(modelId) !== undefined) {
    return;
  }
  throw new HandlerError({
    status: 400,
    message: `Model "${modelId}" is not available on this deployment.`,
  });
};

const resolveInstanceTextModel = ({
  task,
  modelId,
  provider,
  organizationId,
  reasoningEffort,
  reasoningEffortDefault,
  useTaskReasoningDefault,
  ...policy
}: {
  task: ModelTask;
  modelId: string;
  provider: AIProvider;
  organizationId: SafeId<"organization"> | null;
  useTaskReasoningDefault?: boolean | undefined;
  managedOpenRouterCredential?: ManagedOpenRouterCredential | undefined;
} & ReasoningEffortChoice &
  AIRequestPolicy): ResolvedTanStackTextModel => {
  if (!isMockTextAdapterActive()) {
    const availability = checkManagedProviderAvailable(
      provider,
      policy.dataClass,
    );
    if (Result.isError(availability)) {
      throw availability.error;
    }
  }
  const supportedProvider = resolveTanStackTextProvider({ provider });
  assertTanStackProviderTaskSupport(supportedProvider, task);
  if (supportedProvider === "openrouter") {
    const eligibility = assertManagedOpenRouterModel(modelId);
    if (Result.isError(eligibility)) {
      throw eligibility.error;
    }
  }
  assertInstanceModelRated(modelId);

  return buildResolvedTextModel({
    adapter: getInstanceFactory(policy)(modelId),
    keySource: "instance",
    provider: supportedProvider,
    modelId,
    task,
    organizationId,
    reasoningEffort,
    reasoningEffortDefault,
    useTaskReasoningDefault,
  });
};

type TextModelOptions = {
  organizationId: SafeId<"organization"> | null;
  modelTier: ManagedModelTier;
  reasoningEffortDefault?: ReasoningEffort | undefined;
  managedOpenRouterCredential?: ManagedOpenRouterCredential | undefined;
} & AIRequestPolicy;

type TextModelInfoOptions = {
  dataClass: AIDataClass;
  organizationId: SafeId<"organization"> | null;
  modelTier: ManagedModelTier;
};

export const getTanStackTextModelForTask = (
  task: ModelTask,
  orgConfig: OrgAIConfig | null | undefined,
  options: TextModelOptions,
): ResolvedTanStackTextModel =>
  getTanStackTextModelForLookup({ task }, orgConfig, options);

/** The model of a role an admin picks (`browse`), else of its inherited task. */
export const getTanStackTextModelForOverrideGroup = (
  overrideGroup: ModelOverrideGroup,
  orgConfig: OrgAIConfig | null | undefined,
  options: TextModelOptions,
): ResolvedTanStackTextModel =>
  getTanStackTextModelForLookup({ overrideGroup }, orgConfig, options);

// An instance deployment has one setting per task-owning role; a role that
// inherits its task (browse) runs on that task's instance model.
const getTanStackTextModelForLookup = (
  lookup: ModelLookup,
  orgConfig: OrgAIConfig | null | undefined,
  { modelTier, ...options }: TextModelOptions,
): ResolvedTanStackTextModel => {
  const task = modelLookupTask(lookup);
  const selection = orgConfig ? resolveOrgAIModel(orgConfig, lookup) : null;
  if (orgConfig && selection !== null) {
    return resolveByokTextModel({
      task,
      providerConfig: getOrgProviderConfig(orgConfig, selection.provider),
      modelId: selection.modelId,
      organizationId: options.organizationId,
      reasoningEffortDefault: options.reasoningEffortDefault,
    });
  }

  if (orgConfig || !hasConfiguredTanStackInstanceProvider()) {
    throw byokRoleNotConfiguredError(task);
  }

  const provider = getActiveProvider();
  if (!isMockTextAdapterActive()) {
    const availability = checkManagedProviderAvailable(
      provider,
      options.dataClass,
    );
    if (Result.isError(availability)) {
      throw availability.error;
    }
  }
  assertTanStackProviderTaskSupport(
    resolveTanStackTextProvider({ provider }),
    task,
  );
  const modelId = instanceModelIdForTask({ provider, task, modelTier });
  return resolveInstanceTextModel({
    task,
    modelId,
    provider,
    ...options,
  });
};

export const getTanStackTextModelInfoForTask = (
  task: ModelTask,
  orgConfig: OrgAIConfig | null | undefined,
  options: TextModelInfoOptions,
): ResolvedTanStackTextModelInfo =>
  getTanStackTextModelInfoForLookup({ task }, orgConfig, options);

/** Metadata twin of `getTanStackTextModelForLookup`, without an adapter. */
export const getTanStackTextModelInfoForLookup = (
  lookup: ModelLookup,
  orgConfig: OrgAIConfig | null | undefined,
  options: TextModelInfoOptions,
): ResolvedTanStackTextModelInfo => {
  const task = modelLookupTask(lookup);
  const selection = orgConfig ? resolveOrgAIModel(orgConfig, lookup) : null;
  if (orgConfig && selection !== null) {
    const providerConfig = getOrgProviderConfig(orgConfig, selection.provider);
    const region = providerRegion(providerConfig);
    const provider = resolveTanStackTextProvider({
      provider: providerConfig.provider,
      region,
    });
    assertTanStackProviderTaskSupport(provider, task);
    assertTanStackBYOKModelTaskSupport({
      provider,
      modelId: selection.modelId,
      task,
    });
    assertOrgDeploymentModel({
      providerConfig,
      modelId: selection.modelId,
      task,
    });

    return {
      availability: "available",
      keySource: "byok",
      modelId: selection.modelId,
      provider,
      ...(region === undefined ? {} : { region }),
    };
  }

  if (orgConfig || !hasConfiguredTanStackInstanceProvider()) {
    throw byokRoleNotConfiguredError(task);
  }

  const provider = getActiveProvider();
  const supportedProvider = resolveTanStackTextProvider({ provider });
  assertTanStackProviderTaskSupport(supportedProvider, task);
  const modelId = instanceModelIdForTask({
    provider,
    task,
    modelTier: options.modelTier,
  });
  // Metadata must agree with dispatch: never advertise an instance
  // model that resolveInstanceTextModel would refuse as unrated.
  if (supportedProvider === "openrouter") {
    const eligibility = assertManagedOpenRouterModel(modelId);
    if (Result.isError(eligibility)) {
      throw eligibility.error;
    }
  }
  assertInstanceModelRated(modelId);
  return {
    availability:
      isMockTextAdapterActive() ||
      isManagedProviderAvailable(provider, options.dataClass)
        ? "available"
        : "unavailable",
    keySource: "instance",
    modelId,
    provider: supportedProvider,
  };
};

/**
 * Selection string for the reduced-cost lane on this deployment, or
 * null when the lane cannot be served: BYOK orgs settle on their own
 * key, and instance deployments need a configured provider whose
 * fallback model is adapter-servable.
 */
export const resolveFallbackChatSelection = (
  orgConfig: OrgAIConfig | null | undefined,
): string | null => {
  if (orgConfig) {
    return null;
  }
  if (!hasTanStackInstanceProvider()) {
    return null;
  }
  const provider = getActiveProvider();
  if (!isBYOKProvider(provider)) {
    return null;
  }
  const candidate = resolveDefaultModel({
    task: "short-text",
    orgProviders: [provider],
  });
  return candidate === null ? null : `${provider}::${candidate.modelId}`;
};

/**
 * Metadata-only resolution for an explicit per-turn model selection.
 * Mirrors `getTanStackTextModelById`'s provider/key-source branching
 * without constructing an adapter, so metering and analytics can rate
 * the model that actually served the turn rather than the task default.
 */
export const getTanStackTextModelInfoById = (
  modelId: string,
  orgConfig: OrgAIConfig | null | undefined,
  task: ModelTask,
  {
    dataClass,
    modelTier,
  }: { dataClass: AIDataClass; modelTier: ManagedModelTier },
): ResolvedTanStackTextModelInfo => {
  const override = decodeModelOverride(modelId);

  if (!orgConfig && modelTier === MANAGED_MODEL_TIER.fast) {
    return getTanStackTextModelInfoForTask(task, null, {
      dataClass,
      organizationId: null,
      modelTier,
    });
  }

  if (orgConfig) {
    const providerConfig = override.provider
      ? getOrgProviderConfig(orgConfig, override.provider)
      : getPrimaryOrgProvider(orgConfig);
    const region = providerRegion(providerConfig);
    const provider = resolveTanStackTextProvider({
      provider: providerConfig.provider,
      region,
    });
    return {
      availability: "available",
      keySource: "byok",
      modelId: override.modelId,
      provider,
      ...(region === undefined ? {} : { region }),
    };
  }

  if (!hasConfiguredTanStackInstanceProvider() && !override.provider) {
    throw byokRoleNotConfiguredError(task);
  }

  const provider = override.provider ?? getActiveProvider();
  if (provider === "openrouter") {
    const eligibility = assertManagedOpenRouterModel(override.modelId);
    if (Result.isError(eligibility)) {
      throw eligibility.error;
    }
  }
  return {
    availability:
      isMockTextAdapterActive() ||
      isManagedProviderAvailable(provider, dataClass)
        ? "available"
        : "unavailable",
    keySource: "instance",
    modelId: override.modelId,
    provider: resolveTanStackTextProvider({ provider }),
  };
};

/**
 * A per-turn selection chooses among the standard tier's models. On the
 * managed fast tier the task resolves to the fast model instead, with the
 * task's default reasoning; an organization's own key serves the selection.
 */
export const getTanStackTextModelById = (
  modelId: string,
  orgConfig: OrgAIConfig | null | undefined,
  {
    modelTier,
    ...options
  }: {
    task: ModelTask;
    organizationId: SafeId<"organization"> | null;
    modelTier: ManagedModelTier;
    managedOpenRouterCredential?: ManagedOpenRouterCredential | undefined;
  } & ReasoningEffortChoice &
    AIRequestPolicy,
): ResolvedTanStackTextModel => {
  const override = decodeModelOverride(modelId);

  if (!orgConfig && modelTier === MANAGED_MODEL_TIER.fast) {
    const { task, reasoningEffort: _selectedEffort, ...dispatch } = options;
    return getTanStackTextModelForTask(task, null, { ...dispatch, modelTier });
  }

  if (orgConfig) {
    const providerConfig = override.provider
      ? getOrgProviderConfig(orgConfig, override.provider)
      : getPrimaryOrgProvider(orgConfig);
    return resolveByokTextModel({
      task: options.task,
      providerConfig,
      modelId: override.modelId,
      organizationId: options.organizationId,
      reasoningEffort: options.reasoningEffort,
      reasoningEffortDefault: options.reasoningEffortDefault,
      useTaskReasoningDefault: false,
    });
  }

  if (!hasConfiguredTanStackInstanceProvider() && !override.provider) {
    throw byokRoleNotConfiguredError(options.task);
  }

  const provider = override.provider ?? getActiveProvider();
  if (!isMockTextAdapterActive()) {
    const availability = checkManagedProviderAvailable(
      provider,
      options.dataClass,
    );
    if (Result.isError(availability)) {
      throw availability.error;
    }
  }
  const supportedProvider = resolveTanStackTextProvider({ provider });
  const resolvedModelId = override.modelId;
  if (override.provider) {
    if (supportedProvider === "openrouter") {
      const eligibility = assertManagedOpenRouterModel(resolvedModelId);
      if (Result.isError(eligibility)) {
        throw eligibility.error;
      }
    }
    assertInstanceModelRated(resolvedModelId);
    const factory = createTanStackTextAdapterFactory({
      ...options,
      provider: supportedProvider,
    });
    return buildResolvedTextModel({
      adapter: factory(resolvedModelId),
      keySource: "instance",
      provider: supportedProvider,
      modelId: resolvedModelId,
      task: options.task,
      organizationId: options.organizationId,
      reasoningEffort: options.reasoningEffort,
      reasoningEffortDefault: options.reasoningEffortDefault,
      useTaskReasoningDefault: false,
    });
  }

  return resolveInstanceTextModel({
    ...options,
    modelId: resolvedModelId,
    provider: supportedProvider,
    useTaskReasoningDefault: false,
  });
};
