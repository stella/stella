import { panic } from "better-result";

import {
  BYOK_MODEL_OPTIONS,
  MODEL_OVERRIDE_GROUP_TASK,
  MODEL_OVERRIDE_GROUPS,
  MODEL_TASK_OVERRIDE_GROUP,
  resolveCurrentBYOKModelId,
  resolveDefaultModel,
  resolveWorkingBYOKModelForTask,
} from "@stll/ai-catalog";
import type {
  AIProvider,
  BYOKProvider,
  DecisionModelProvider,
  ModelOverrideGroup,
  ModelTask,
} from "@stll/ai-catalog";

import type { UsageServiceTier } from "@/api/db/schema";
import type { AzureFoundryDeployment } from "@/api/lib/azure-foundry";
import type { OpenAICompatibleModel } from "@/api/lib/openai-compatible/config";

export type DataRegion = "eu" | "global" | "ch";
export type AIRequestServiceTier = UsageServiceTier;

/**
 * Check whether a provider supports regional routing.
 * Used at config save time to reject unsupported
 * provider + region combinations.
 */
export const supportsRegion = (_provider: AIProvider): boolean => false;

/**
 * Sampling temperature per logical role.
 *
 * Legal work prioritizes determinism over creativity. Every role
 * is pinned to 0 so the same input yields the same output.
 */
export const getTemperatureForTask = (_task: ModelTask): number => 0;

/**
 * Whether stella may annotate this AI request with prompt-cache
 * markers. `reason: "org-disabled"` means the org turned the
 * setting off; future variants (e.g. ZDR) compose into the
 * disabled case.
 *
 * When `enabled`, `scopeKey` carries an optional stable string
 * used as the OpenAI `prompt_cache_key` (cache-shard routing) and surfaces in
 * telemetry. `null` means no routing key; opportunistic caching only.
 */
export type CachingDecision =
  | { enabled: false; reason: "org-disabled" }
  | { enabled: true; ttl: "5m"; scopeKey: string | null };

export const resolveCaching = ({
  promptCachingEnabled,
  scopeKey,
}: {
  promptCachingEnabled: boolean;
  task: ModelTask;
  scopeKey: string | null;
}): CachingDecision => {
  if (!promptCachingEnabled) {
    return { enabled: false, reason: "org-disabled" };
  }
  return { enabled: true, ttl: "5m", scopeKey };
};

export type OrgAIConfig = {
  providers: OrgAIProviderConfig[];
  /**
   * Per-role model selection. Every role must resolve to a
   * configured provider. Additional configured providers may
   * be stored for later assignment.
   */
  overrideModels: Partial<
    Record<ModelOverrideGroup, OrgAIModelSelection | undefined>
  > | null;
  /**
   * The model typed decisions go to (see `lib/decisions/decide.ts`). It is
   * not one of the generative roles: a decision model answers choice and
   * yes/no questions with probabilities and writes no text, so it has its
   * own provider space. OpenAI may reuse the org's generative key. Null means
   * the org has none; the instance's, if any, answers then.
   */
  decision: OrgDecisionModelConfig | null;
};

export { DECISION_MODEL_PROVIDERS } from "@stll/ai-catalog";
export type { DecisionModelProvider };

type StoredKeyIdentity = {
  /**
   * Names this entry of the key, so two reads can tell whether the key was
   * entered anew between them. Random, set whenever a key is stored; absent on
   * a key stored before keys had one.
   */
  apiKeyId?: string | undefined;
};

export type OrgDecisionModelConfig =
  | ({
      provider: "typesafe";
      apiKey: string;
      modelId: string;
    } & StoredKeyIdentity)
  | ({
      provider: "openai";
      /** Absent reuses the organization's generative OpenAI key. */
      apiKey?: string | undefined;
      region: "eu" | "global";
      modelId: string;
    } & StoredKeyIdentity);

type StandardOrgAIProviderConfig = StoredKeyIdentity & {
  provider: Exclude<
    AIProvider,
    "azure_foundry" | "openai_compatible" | "huggingface" | "anthropic"
  >;
  /** Decrypted API key. */
  apiKey: string;
  /** Stored endpoint selection; validated against the provider on save. */
  region?: DataRegion | undefined;
};

type AnthropicOrgAIProviderConfig = StoredKeyIdentity & {
  provider: "anthropic";
  apiKey: string;
  /** Stored in the encrypted configuration alongside the key. */
  anthropicWorkspaceId?: string | undefined;
  region?: DataRegion | undefined;
};

type AzureFoundryOrgAIProviderConfig = StoredKeyIdentity & {
  provider: "azure_foundry";
  /** Decrypted API key. */
  apiKey: string;
  /**
   * The resource endpoint, `https://<resource host>/openai`. Configs saved
   * before endpoints were reduced to their resource may hold a project path;
   * read it through `azureFoundryConfigState`, which normalizes it again.
   */
  baseURL: string;
  /**
   * Deployments that answered a call on their family's API when the config
   * was saved: their names are the model ids the organization picks from.
   * Absent on configs saved before deployments were validated (read them
   * through `azureFoundryConfigState`).
   */
  deployments?: AzureFoundryDeployment[] | undefined;
};

type OpenAICompatibleOrgAIProviderConfig = StoredKeyIdentity & {
  provider: "openai_compatible";
  /** Decrypted API key; absent when the server takes none. */
  apiKey?: string | undefined;
  /**
   * The server's API root (`<origin><path>`, no trailing slash). Read it
   * through `openAICompatibleConfigState`, which applies the current
   * network policy.
   */
  baseURL: string;
  /** The models the server served when the config was saved. */
  models: OpenAICompatibleModel[];
};

type HuggingFaceOrgAIProviderConfig = StoredKeyIdentity & {
  provider: "huggingface";
  /** Decrypted API key (HF user token or Inference Endpoint token). */
  apiKey: string;
  /**
   * OpenAI-compatible base URL of the Inference Endpoint
   * (e.g. https://<id>.endpoints.huggingface.cloud/v1).
   */
  baseURL: string;
};

export type OrgAIProviderConfig =
  | StandardOrgAIProviderConfig
  | AnthropicOrgAIProviderConfig
  | AzureFoundryOrgAIProviderConfig
  | OpenAICompatibleOrgAIProviderConfig
  | HuggingFaceOrgAIProviderConfig;

export type OrgAIModelSelection = {
  provider: AIProvider;
  modelId: string;
};

export const normalizeProviderRegion = (
  provider: AIProvider,
  region: DataRegion | undefined,
): DataRegion => {
  if (supportsRegion(provider) && region) {
    return region;
  }

  return "global";
};

const normalizeOrgAIProviderConfig = (
  config: OrgAIProviderConfig,
): OrgAIProviderConfig => {
  switch (config.provider) {
    case "azure_foundry":
      // An explicit branch: an `apiVersion` an older config stored is not
      // carried over, because every request sends `v1`.
      return {
        provider: config.provider,
        apiKey: config.apiKey,
        ...(config.apiKeyId === undefined ? {} : { apiKeyId: config.apiKeyId }),
        baseURL: config.baseURL,
        ...(config.deployments === undefined
          ? {}
          : { deployments: config.deployments }),
      };
    case "openai_compatible":
    case "huggingface":
      return config;
    case "google":
    case "openrouter":
    case "openai":
    case "anthropic":
    case "bedrock":
    case "mistral":
      return {
        ...config,
        region: normalizeProviderRegion(config.provider, config.region),
      };
    default:
      return panic("Unsupported AI provider configuration");
  }
};

const isBYOKProviderId = (provider: AIProvider): provider is BYOKProvider =>
  provider in BYOK_MODEL_OPTIONS;

/**
 * Auto-heal a per-role model selection so it resolves to a model that
 * actually works on the SAME provider. A catalog bump can drop a model
 * id that an org previously pinned; the stored config still decrypts
 * (the id is any non-empty string), but generation would 400 (PDF
 * role) or forward a retired id to the provider (other roles). A
 * retired model with a successor reads as that successor
 * (`RETIRED_BYOK_MODEL_SUCCESSORS`); any other pinned model that is no
 * longer offered falls back to the provider's per-role default.
 *
 * Left unchanged when: the model is still offered; the provider is not
 * a BYOK provider (nothing to heal to on the same provider); or the
 * provider has no valid model for the role at all (mistral + pdf,
 * which has no document-capable model). Those residual cases are
 * surfaced by generation-time validation rather than silently rerouted
 * to a different provider.
 */
const healOverrideModel = (
  role: ModelOverrideGroup,
  selection: OrgAIModelSelection,
): OrgAIModelSelection => {
  if (!isBYOKProviderId(selection.provider)) {
    return selection;
  }
  const working = resolveWorkingBYOKModelForTask({
    provider: selection.provider,
    modelId: selection.modelId,
    task: MODEL_OVERRIDE_GROUP_TASK[role],
  });
  if (!working || working === selection.modelId) {
    return selection;
  }
  return { provider: selection.provider, modelId: working };
};

const healOverrideModels = (
  overrideModels: OrgAIConfig["overrideModels"],
): OrgAIConfig["overrideModels"] => {
  if (overrideModels === null) {
    return null;
  }
  // Every role, derived from the role list: a hand-written list silently
  // dropped any role it did not name when the config was read back.
  return Object.fromEntries(
    MODEL_OVERRIDE_GROUPS.flatMap((role) => {
      const selection = overrideModels[role];
      return selection === undefined
        ? []
        : [[role, healOverrideModel(role, selection)] as const];
    }),
  );
};

/**
 * A stored selection as it runs today: a retired model reads as its
 * successor. Configs read through `normalizeOrgAIConfig` are already healed;
 * this keeps every other config source (a config built in memory, a test
 * fixture) from dispatching a retired ID.
 */
const currentOrgAIModelSelection = (
  selection: OrgAIModelSelection,
): OrgAIModelSelection => {
  const modelId = resolveCurrentBYOKModelId(selection);
  return modelId === selection.modelId
    ? selection
    : { provider: selection.provider, modelId };
};

/** Task defaults stay distinct from persisted override groups. */
export const resolveOrgAIModelForTask = (
  config: OrgAIConfig,
  task: ModelTask,
): OrgAIModelSelection | null => {
  const override = config.overrideModels?.[MODEL_TASK_OVERRIDE_GROUP[task]];
  if (override !== undefined) {
    return currentOrgAIModelSelection(override);
  }
  const candidate = resolveDefaultModel({
    task,
    orgProviders: config.providers.map(({ provider }) => provider),
  });
  return candidate === null
    ? null
    : { provider: candidate.provider, modelId: candidate.modelId };
};

/**
 * The model a role runs on: the admin's pick for that role, else the model of
 * the task it inherits (`MODEL_OVERRIDE_GROUP_TASK`). For a role that owns its
 * task this equals the task lookup; `browse` unset runs on the org's fast
 * model, whether the admin picked one or it is the catalog default.
 */
export const resolveOrgAIModelForOverrideGroup = (
  config: OrgAIConfig,
  group: ModelOverrideGroup,
): OrgAIModelSelection | null => {
  const override = config.overrideModels?.[group];
  return override === undefined
    ? resolveOrgAIModelForTask(config, MODEL_OVERRIDE_GROUP_TASK[group])
    : currentOrgAIModelSelection(override);
};

/**
 * What a model call is for: a task (its role's pick, else the task default)
 * or a role whose pick the admin makes (its pick, else the task it inherits).
 * The task decides capability checks and sampling; the lookup decides the
 * model and is what usage analytics records.
 */
export type ModelLookup =
  { task: ModelTask } | { overrideGroup: ModelOverrideGroup };

export const modelLookupTask = (lookup: ModelLookup): ModelTask =>
  "task" in lookup
    ? lookup.task
    : MODEL_OVERRIDE_GROUP_TASK[lookup.overrideGroup];

/** The label usage analytics records: the task, or the role it ran for. */
export const modelLookupLabel = (
  lookup: ModelLookup,
): ModelTask | ModelOverrideGroup =>
  "task" in lookup ? lookup.task : lookup.overrideGroup;

export const resolveOrgAIModel = (
  config: OrgAIConfig,
  lookup: ModelLookup,
): OrgAIModelSelection | null =>
  "task" in lookup
    ? resolveOrgAIModelForTask(config, lookup.task)
    : resolveOrgAIModelForOverrideGroup(config, lookup.overrideGroup);

export const normalizeOrgAIConfig = (config: OrgAIConfig): OrgAIConfig => ({
  providers: config.providers.map(normalizeOrgAIProviderConfig),
  overrideModels: healOverrideModels(config.overrideModels),
  decision: config.decision,
});
