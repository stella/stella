/**
 * Canonical AI provider and model catalog.
 *
 * Single source of truth for every provider/model identifier stella
 * offers. Imported by the API runtime
 * (`apps/api/src/lib/tanstack-ai-models.ts`)
 * and the BYOK settings UI (`apps/web`), so the picker can never offer
 * a model the backend rejects, and vice versa.
 *
 * Pure data: no provider SDKs, no env access, no side effects. This is
 * deliberate so scripts (the nightly upstream-validation check) and
 * both apps can import it cheaply. Keep it that way. The only runtime
 * dependency is valibot, used solely to construct branded types the
 * same way the rest of the repo does.
 *
 * Model IDs go stale when providers rename or retire models. The
 * nightly `model-catalog-upstream` check
 * (`packages/scripts/src/model-catalog-upstream.ts`) validates every
 * ID here against live provider/aggregator listings so a retired model
 * fails CI instead of 400-ing a user at runtime.
 */
import * as v from "valibot";

import { ANTHROPIC_THINKING_FORMS } from "./anthropic-thinking";
import type { AnthropicThinkingSupport } from "./anthropic-thinking";
import {
  MODEL_DEFAULT_REASONING_EFFORTS,
  MODEL_DOCUMENT_INPUT_OPTIONS,
  MODEL_IMAGE_INPUT_CAPABILITIES,
  MODEL_OUTPUT_TOKEN_LIMITS,
  MODEL_REASONING_EFFORTS,
  MODEL_RELEASE_DATES,
  MODEL_TEMPERATURE_POLICIES,
} from "./capabilities.gen";
import {
  DEFAULT_RATIONALE_BY_GROUP,
  MODEL_DEFAULTS_LEDGER,
  MODEL_OVERRIDE_GROUP_TASK,
  MODEL_TASK_OVERRIDE_GROUP,
  resolveDefaultModel,
} from "./model-defaults-ledger";
import type {
  ModelDefaultRationale,
  ModelOverrideGroup,
  ModelTask,
} from "./model-defaults-ledger";
import type { ModelRate } from "./model-rate";
import type { RETAINED_MODELS_DEV_RATE_ENTRIES } from "./model-rate-policy";
import { MODEL_RATES } from "./model-rates.gen";
import { MODEL_REASONING_CAPABILITIES } from "./reasoning-capabilities";
import type { ModelReasoningCapabilities } from "./reasoning-capabilities";

export {
  MODEL_TASKS,
  MODEL_OVERRIDE_GROUPS,
  MODEL_TASK_OVERRIDE_GROUP,
  MODEL_OVERRIDE_GROUP_TASK,
  inheritedOverrideGroup,
  isOptionalModelOverrideGroup,
  resolveDefaultModel,
  resolveDefaultOverrideModels,
} from "./model-defaults-ledger";
export type { ModelTask, ModelOverrideGroup } from "./model-defaults-ledger";

export {
  MODEL_RATE_UNITS_PER_USD,
  getStandardModelRate,
  resolveModelRate,
} from "./model-rate";
export type { ModelRate, ModelRateAmounts } from "./model-rate";
export {
  MODELS_DEV_RATE_CORRECTIONS,
  MODELS_DEV_RATE_PROVIDER_BY_CATALOG_PROVIDER,
  MODELS_DEV_RATE_SOURCE_ALIASES,
  RETAINED_MODELS_DEV_RATE_ENTRIES,
} from "./model-rate-policy";
export type { ModelsDevRateProvider } from "./model-rate-policy";

export const TEMPERATURE_POLICIES = ["emit", "omit"] as const;

export type TemperaturePolicy = (typeof TEMPERATURE_POLICIES)[number];

export const IMAGE_INPUT_CAPABILITIES = [
  "supported",
  "unsupported",
  "unknown",
] as const;

export type ImageInputCapability = (typeof IMAGE_INPUT_CAPABILITIES)[number];

export const STREAMING_TOOL_USE_SUPPORTS = [
  "supported",
  "unsupported",
] as const;

export type StreamingToolUseSupport =
  (typeof STREAMING_TOOL_USE_SUPPORTS)[number];

export const AI_PROVIDERS = [
  "google",
  "openrouter",
  "openai",
  "azure_foundry",
  "anthropic",
  "bedrock",
  "mistral",
  "openai_compatible",
  "huggingface",
] as const;

export type AIProvider = (typeof AI_PROVIDERS)[number];

/**
 * Providers stella stores and lists but runs nothing on. The list only
 * shrinks: the `ai-providers-without-runtime` ratchet metric counts its
 * entries, so adding one needs a reviewed allowance. A member leaves it by
 * gaining a runtime (its row in `AI_PROVIDER_RUNTIME`) or by leaving
 * `AI_PROVIDERS`.
 */
export const AI_PROVIDERS_WITHOUT_RUNTIME = ["huggingface"] as const;

export type AIProviderWithoutRuntime =
  (typeof AI_PROVIDERS_WITHOUT_RUNTIME)[number];

/**
 * How stella runs each provider, total over `AI_PROVIDERS`. `catalog`
 * providers serve the curated model catalog below. `deployment` providers run
 * the organization's own deployments, validated when the organization saves
 * them: the catalog offers, prices and describes none of them by name.
 * `without-runtime` is legal only for the members of
 * `AI_PROVIDERS_WITHOUT_RUNTIME`, so deleting a provider's runtime fails here
 * until the provider leaves `AI_PROVIDERS` or enters that ratcheted list.
 */
export const AI_PROVIDER_RUNTIME = {
  google: "catalog",
  openrouter: "catalog",
  openai: "catalog",
  azure_foundry: "deployment",
  anthropic: "catalog",
  bedrock: "catalog",
  mistral: "catalog",
  openai_compatible: "deployment",
  huggingface: "without-runtime",
} as const satisfies {
  [TProvider in AIProvider]: TProvider extends AIProviderWithoutRuntime
    ? "without-runtime"
    : "catalog" | "deployment";
};

export type AIProviderRuntime = (typeof AI_PROVIDER_RUNTIME)[AIProvider];

export const isAIProviderWithoutRuntime = (
  provider: AIProvider,
): provider is AIProviderWithoutRuntime =>
  AI_PROVIDERS_WITHOUT_RUNTIME.some((candidate) => candidate === provider);

export type TanStackAIProvider = {
  [
    TProvider in AIProvider
  ]: (typeof AI_PROVIDER_RUNTIME)[TProvider] extends "catalog"
    ? TProvider
    : never;
}[AIProvider];

export const TANSTACK_AI_PROVIDERS = [
  "google",
  "openrouter",
  "openai",
  "anthropic",
  "bedrock",
  "mistral",
] as const satisfies readonly TanStackAIProvider[];

type MissingTanStackAIProvider = Exclude<
  TanStackAIProvider,
  (typeof TANSTACK_AI_PROVIDERS)[number]
>;

true satisfies MissingTanStackAIProvider extends never ? true : never;

export type TanStackDeploymentAIProvider = {
  [
    TProvider in AIProvider
  ]: (typeof AI_PROVIDER_RUNTIME)[TProvider] extends "deployment"
    ? TProvider
    : never;
}[AIProvider];

/** Providers whose model ids are the organization's validated deployments. */
export const TANSTACK_DEPLOYMENT_AI_PROVIDERS = [
  "azure_foundry",
  "openai_compatible",
] as const satisfies readonly TanStackDeploymentAIProvider[];

type MissingTanStackDeploymentAIProvider = Exclude<
  TanStackDeploymentAIProvider,
  (typeof TANSTACK_DEPLOYMENT_AI_PROVIDERS)[number]
>;

true satisfies MissingTanStackDeploymentAIProvider extends never ? true : never;

/**
 * Azure AI Foundry limits the settings form and the API both enforce: Azure's
 * deployment-name rule (letters, digits, `.`, `_`, `-`, at most 64) and how
 * many deployments one organization registers.
 */
export const AZURE_FOUNDRY_DEPLOYMENT_NAME_PATTERN =
  "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
export const AZURE_FOUNDRY_MAX_DEPLOYMENTS = 16;

/**
 * OpenAI-compatible server limits the settings form and the API both
 * enforce: a model id as such servers name models (`qwen3:32b`,
 * `meta-llama/Llama-3.1-8B-Instruct`, `hf.co/org/model:Q4_K_M`), how many
 * models one organization registers, and the context window an admin may
 * declare for one.
 */
export const OPENAI_COMPATIBLE_MODEL_ID_PATTERN =
  "^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$";
export const OPENAI_COMPATIBLE_MAX_MODELS = 16;
export const OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS = {
  min: 2048,
  max: 10_000_000,
} as const;

export const isTanStackDeploymentAIProvider = (
  provider: string,
): provider is TanStackDeploymentAIProvider =>
  TANSTACK_DEPLOYMENT_AI_PROVIDERS.some((candidate) => candidate === provider);

/** Every provider an organization can configure and run models on. */
export const ORGANIZATION_AI_PROVIDERS = [
  ...TANSTACK_AI_PROVIDERS,
  ...TANSTACK_DEPLOYMENT_AI_PROVIDERS,
] as const;

export type OrganizationAIProvider = (typeof ORGANIZATION_AI_PROVIDERS)[number];

export const MODEL_CATALOG_PROVIDER_KIND = {
  google: "first-party",
  openrouter: "aggregator",
  openai: "first-party",
  anthropic: "first-party",
  bedrock: "platform",
  mistral: "first-party",
} as const satisfies Record<
  TanStackAIProvider,
  "aggregator" | "first-party" | "platform"
>;

/** Providers whose picker IDs map directly to public first-party catalogs. */
export type FirstPartyModelProvider = {
  [
    TProvider in TanStackAIProvider
  ]: (typeof MODEL_CATALOG_PROVIDER_KIND)[TProvider] extends "first-party"
    ? TProvider
    : never;
}[TanStackAIProvider];

const FIRST_PARTY_MODEL_PROVIDER_VALUES = [
  "google",
  "openai",
  "anthropic",
  "mistral",
] as const satisfies readonly FirstPartyModelProvider[];

/**
 * Runtime form of the first-party provider union. The conditional annotation
 * makes adding a first-party policy without adding its discovery implementation
 * a compile error.
 */
export const FIRST_PARTY_MODEL_PROVIDERS: Exclude<
  FirstPartyModelProvider,
  (typeof FIRST_PARTY_MODEL_PROVIDER_VALUES)[number]
> extends never
  ? typeof FIRST_PARTY_MODEL_PROVIDER_VALUES
  : never = FIRST_PARTY_MODEL_PROVIDER_VALUES;

const GPT_63_ASTRA_MODEL_IDS = {
  openai: "gpt-6.3-astra",
  openrouter: "openai/gpt-6.3-astra",
} as const;

/**
 * Provider IDs for the GPT-6.2 family, kept in one row per member like GPT-6
 * below.
 */
const GPT_62_MODEL_IDS = {
  astra: { openai: "gpt-6.2-astra", openrouter: "openai/gpt-6.2-astra" },
  sol: { openai: "gpt-6.2-sol", openrouter: "openai/gpt-6.2-sol" },
} as const;
const GPT_62_OPENAI_MODEL_IDS = Object.values(GPT_62_MODEL_IDS).map(
  ({ openai }) => openai,
);
const GPT_62_OPENROUTER_MODEL_IDS = Object.values(GPT_62_MODEL_IDS).map(
  ({ openrouter }) => openrouter,
);

/**
 * Provider IDs for the GPT-6.1 family, kept in one row per member like GPT-6
 * below.
 */
const GPT_61_MODEL_IDS = {
  sol: { openai: "gpt-6.1-sol", openrouter: "openai/gpt-6.1-sol" },
  terra: { openai: "gpt-6.1-terra", openrouter: "openai/gpt-6.1-terra" },
} as const;
const GPT_61_OPENAI_MODEL_IDS = Object.values(GPT_61_MODEL_IDS).map(
  ({ openai }) => openai,
);
const GPT_61_OPENROUTER_MODEL_IDS = Object.values(GPT_61_MODEL_IDS).map(
  ({ openrouter }) => openrouter,
);

/**
 * Provider IDs for the GPT-6 family. Like GPT-5.6 below, one row feeds both
 * the OpenAI and the OpenRouter picker.
 */
const GPT_6_MODEL_IDS = {
  astra: { openai: "gpt-6-astra", openrouter: "openai/gpt-6-astra" },
  sol: { openai: "gpt-6-sol", openrouter: "openai/gpt-6-sol" },
  luna: { openai: "gpt-6-luna", openrouter: "openai/gpt-6-luna" },
} as const;
const GPT_6_OPENAI_MODEL_IDS = Object.values(GPT_6_MODEL_IDS).map(
  ({ openai }) => openai,
);
const GPT_6_OPENROUTER_MODEL_IDS = Object.values(GPT_6_MODEL_IDS).map(
  ({ openrouter }) => openrouter,
);

/**
 * Provider IDs for the GPT-5.6 family. OpenAI exposes Sol through the
 * `gpt-5.6` alias while OpenRouter uses the explicit `gpt-5.6-sol` ID. Keep
 * both routes in one row so adding a family member cannot update one picker
 * and silently omit the other.
 */
const GPT_56_MODEL_IDS = {
  sol: { openai: "gpt-5.6", openrouter: "openai/gpt-5.6-sol" },
  terra: { openai: "gpt-5.6-terra", openrouter: "openai/gpt-5.6-terra" },
  luna: { openai: "gpt-5.6-luna", openrouter: "openai/gpt-5.6-luna" },
} as const;
const GPT_56_OPENAI_MODEL_IDS = Object.values(GPT_56_MODEL_IDS).map(
  ({ openai }) => openai,
);
const GPT_56_OPENROUTER_MODEL_IDS = Object.values(GPT_56_MODEL_IDS).map(
  ({ openrouter }) => openrouter,
);

type BYOKRoleDefault =
  | {
      kind: "default";
      modelId: string;
      rationaleKey: `organization.aiConfig.defaultRationale.${ModelOverrideGroup}`;
    }
  | { kind: "unsupported" };

const defaultPresentation = <TModelId extends string>(entry: {
  candidate: { modelId: TModelId };
  rationale: ModelDefaultRationale;
}) => ({
  kind: "default" as const,
  modelId: entry.candidate.modelId,
  rationaleKey: entry.rationale.rationaleKey,
});

/**
 * A role without defaults of its own shows the default of the task it
 * inherits (`MODEL_OVERRIDE_GROUP_TASK`), explained in its own words.
 */
const inheritedRolePresentation = <TModelId extends string>(
  group: ModelOverrideGroup,
  inherited: {
    candidate: { modelId: TModelId };
    rationale: ModelDefaultRationale;
  },
) => ({
  ...defaultPresentation(inherited),
  rationaleKey: DEFAULT_RATIONALE_BY_GROUP[group].rationaleKey,
});

const BROWSE_DEFAULTS = MODEL_DEFAULTS_LEDGER[MODEL_OVERRIDE_GROUP_TASK.browse];

/** Default labels in the override editor derive from the task ledger. */
export const BYOK_DEFAULT_MODELS = {
  google: {
    fast: defaultPresentation(MODEL_DEFAULTS_LEDGER["short-text"].google),
    chat: defaultPresentation(MODEL_DEFAULTS_LEDGER.chat.google),
    reasoning: defaultPresentation(MODEL_DEFAULTS_LEDGER.reasoning.google),
    pdf: defaultPresentation(MODEL_DEFAULTS_LEDGER.pdf.google),
    browse: inheritedRolePresentation("browse", BROWSE_DEFAULTS.google),
  },
  openrouter: {
    fast: defaultPresentation(MODEL_DEFAULTS_LEDGER["short-text"].openrouter),
    chat: defaultPresentation(MODEL_DEFAULTS_LEDGER.chat.openrouter),
    reasoning: defaultPresentation(MODEL_DEFAULTS_LEDGER.reasoning.openrouter),
    pdf: defaultPresentation(MODEL_DEFAULTS_LEDGER.pdf.openrouter),
    browse: inheritedRolePresentation("browse", BROWSE_DEFAULTS.openrouter),
  },
  openai: {
    fast: defaultPresentation(MODEL_DEFAULTS_LEDGER["short-text"].openai),
    chat: defaultPresentation(MODEL_DEFAULTS_LEDGER.chat.openai),
    reasoning: defaultPresentation(MODEL_DEFAULTS_LEDGER.reasoning.openai),
    pdf: defaultPresentation(MODEL_DEFAULTS_LEDGER.pdf.openai),
    browse: inheritedRolePresentation("browse", BROWSE_DEFAULTS.openai),
  },
  anthropic: {
    fast: defaultPresentation(MODEL_DEFAULTS_LEDGER["short-text"].anthropic),
    chat: defaultPresentation(MODEL_DEFAULTS_LEDGER.chat.anthropic),
    reasoning: defaultPresentation(MODEL_DEFAULTS_LEDGER.reasoning.anthropic),
    pdf: defaultPresentation(MODEL_DEFAULTS_LEDGER.pdf.anthropic),
    browse: inheritedRolePresentation("browse", BROWSE_DEFAULTS.anthropic),
  },
  bedrock: {
    fast: defaultPresentation(MODEL_DEFAULTS_LEDGER["short-text"].bedrock),
    chat: defaultPresentation(MODEL_DEFAULTS_LEDGER.chat.bedrock),
    reasoning: defaultPresentation(MODEL_DEFAULTS_LEDGER.reasoning.bedrock),
    pdf: defaultPresentation(MODEL_DEFAULTS_LEDGER.pdf.bedrock),
    browse: inheritedRolePresentation("browse", BROWSE_DEFAULTS.bedrock),
  },
  mistral: {
    fast: defaultPresentation(MODEL_DEFAULTS_LEDGER["short-text"].mistral),
    chat: defaultPresentation(MODEL_DEFAULTS_LEDGER.chat.mistral),
    reasoning: defaultPresentation(MODEL_DEFAULTS_LEDGER.reasoning.mistral),
    pdf: { kind: MODEL_DEFAULTS_LEDGER.pdf.mistral.kind },
    browse: inheritedRolePresentation("browse", BROWSE_DEFAULTS.mistral),
  },
} as const satisfies Record<
  TanStackAIProvider,
  Record<ModelOverrideGroup, BYOKRoleDefault>
>;

/**
 * BYOK-offered model IDs per provider — the curated catalog users pick
 * from in org settings, and the server-side allowlist the API enforces.
 * The frontend list is not a security boundary; this is what the API
 * accepts.
 *
 * Limited to providers the TanStack AI integration supports for BYOK.
 * Providers without a first-class TanStack adapter path are intentionally
 * not accepted at this boundary.
 */
export const BYOK_MODEL_OPTIONS = {
  google: [
    "gemini-helium",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-4-carbon",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-pro-preview",
  ],
  anthropic: [
    "claude-sonnet-5-6",
    "claude-sonnet-5-5",
    "claude-sonnet-5",
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-fable-5",
    "claude-opus-5-6",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-sonnet-4-6",
    "claude-opus-4-6",
    "claude-haiku-5-5",
    "claude-haiku-4-5-20251001",
  ],
  openai: [
    ...GPT_62_OPENAI_MODEL_IDS,
    GPT_63_ASTRA_MODEL_IDS.openai,
    ...GPT_61_OPENAI_MODEL_IDS,
    ...GPT_6_OPENAI_MODEL_IDS,
    ...GPT_56_OPENAI_MODEL_IDS,
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.2",
  ],
  openrouter: [
    ...GPT_62_OPENROUTER_MODEL_IDS,
    GPT_63_ASTRA_MODEL_IDS.openrouter,
    ...GPT_61_OPENROUTER_MODEL_IDS,
    ...GPT_6_OPENROUTER_MODEL_IDS,
    ...GPT_56_OPENROUTER_MODEL_IDS,
    "google/gemini-helium",
    "google/gemini-4-neon",
    "google/gemini-4-hydrogen",
    "google/gemini-4-carbon",
    "google/gemini-3.8-flash",
    "google/gemini-3.6-flash",
    "google/gemini-3.5-flash-lite",
    "google/gemini-3.1-pro-preview",
    "anthropic/claude-haiku-5.5",
    "anthropic/claude-opus-5.6",
    "anthropic/claude-sonnet-5.6",
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-sonnet-5",
    "anthropic/claude-opus-5",
    "anthropic/claude-opus-4.8",
    "anthropic/claude-sonnet-4.6",
    "openai/gpt-5.5",
    "openai/gpt-5.4-mini",
    "mistralai/mistral-5-flash",
    "mistralai/mistral-5-nano",
  ],
  bedrock: [
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us.anthropic.claude-haiku-5-5",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    "us.amazon.nova-pro-v1:0",
    "us.amazon.nova-lite-v1:0",
    "us.amazon.nova-micro-v1:0",
    "openai.gpt-oss-120b-1:0",
    "openai.gpt-oss-20b-1:0",
  ],
  mistral: [
    "mistral-5-flash",
    "mistral-5-nano",
    "mistral-large-4",
    "mistral-large-latest",
    "mistral-small-latest",
  ],
} as const satisfies Record<TanStackAIProvider, readonly string[]>;

export type BYOKProvider = keyof typeof BYOK_MODEL_OPTIONS;

/** The sampling overrides a request can carry, by their snake_case names. */
export const SAMPLING_FIELDS = ["temperature", "top_p", "top_k"] as const;

export type SamplingField = (typeof SAMPLING_FIELDS)[number];

/**
 * The sampling fields each provider's request endpoint accepts at all,
 * whatever the model. This is the one place that decides which sampling
 * fields may reach a provider: the generated temperature policy and the
 * model defaults ledger may emit a field only where it is listed here, and
 * a test in apps/api holds every list to the provider's vendored request
 * schema. Anthropic's Messages API, at the version the official SDK sends,
 * accepts no sampling field on any model.
 */
export const PROVIDER_SAMPLING_FIELDS = {
  google: ["temperature", "top_p", "top_k"],
  openrouter: ["temperature", "top_p", "top_k"],
  openai: ["temperature", "top_p"],
  anthropic: [],
  bedrock: ["temperature", "top_p"],
  mistral: ["temperature", "top_p", "top_k"],
} as const satisfies Record<BYOKProvider, readonly SamplingField[]>;

/** The providers whose endpoint accepts `field`. */
export type ProviderAcceptingSamplingField<TField extends SamplingField> = {
  [
    TProvider in BYOKProvider
  ]: TField extends (typeof PROVIDER_SAMPLING_FIELDS)[TProvider][number]
    ? TProvider
    : never;
}[BYOKProvider];

const PROVIDER_SAMPLING_FIELDS_BY_NAME: Readonly<
  Record<string, readonly SamplingField[]>
> = PROVIDER_SAMPLING_FIELDS;

/**
 * Whether `provider`'s endpoint accepts `field`. An unknown provider accepts
 * none, so nothing is sent to it.
 */
export const providerAcceptsSamplingField = (
  provider: string,
  field: SamplingField,
): boolean =>
  Object.hasOwn(PROVIDER_SAMPLING_FIELDS_BY_NAME, provider) &&
  (PROVIDER_SAMPLING_FIELDS_BY_NAME[provider]?.includes(field) ?? false);

// Input data for the capability generator
// (packages/scripts/src/model-catalog-capabilities-gen.ts).
export { IMAGE_INPUT_OVERRIDES } from "./capabilities-overrides";
export type {
  ImageInputOverride,
  ImageInputOverrides,
} from "./capabilities-overrides";
export { CAPABILITY_OVERRIDES } from "./capabilities-overrides";
export type { CapabilityOverride } from "./capabilities-overrides";
export { DOCUMENT_INPUT_OVERRIDES } from "./document-input-overrides";
export type { DocumentInputOverride } from "./document-input-overrides";

export type BYOKModelIdByProvider = {
  [TProvider in BYOKProvider]: (typeof BYOK_MODEL_OPTIONS)[TProvider][number];
};

export type OfferedBYOKModelId = BYOKModelIdByProvider[BYOKProvider];

type RetiredBYOKModelSuccessors = {
  readonly [TProvider in BYOKProvider]: Readonly<
    Record<string, BYOKModelIdByProvider[TProvider]>
  >;
};

/**
 * Models the catalog no longer offers, each mapped to the offered model of
 * the same provider that replaces it. A stored choice (an organization's role
 * override, a thread's model pick, a deployment's model setting) that names a
 * retired model reads as its successor, so it never resolves to a dead ID or
 * silently falls back to no choice. A successor must be offered (typed), and
 * a retired ID must not be (checked below), so retiring a successor later
 * fails typecheck until its own entry here points onward.
 */
export const RETIRED_BYOK_MODEL_SUCCESSORS = {
  google: {
    "gemini-4-argon": "gemini-4-hydrogen",
    "gemini-3.7-flash": "gemini-3.8-flash",
    "gemini-3.5-flash": "gemini-3.8-flash",
    "gemini-3.1-flash-lite": "gemini-3.5-flash-lite",
  },
  openrouter: {
    "google/gemini-4-argon": "google/gemini-4-hydrogen",
    "google/gemini-3.7-flash": "google/gemini-3.8-flash",
    "google/gemini-3.5-flash": "google/gemini-3.8-flash",
    "google/gemini-3.1-flash-lite": "google/gemini-3.5-flash-lite",
  },
  openai: {
    "gpt-5.4-nano": "gpt-5.4-mini",
  },
  anthropic: {},
  bedrock: {},
  mistral: {
    "mistral-medium-latest": "mistral-large-4",
  },
} as const satisfies RetiredBYOKModelSuccessors;

type OfferedRetiredBYOKModelId = {
  [TProvider in BYOKProvider]: Extract<
    keyof (typeof RETIRED_BYOK_MODEL_SUCCESSORS)[TProvider],
    BYOKModelIdByProvider[TProvider]
  >;
}[BYOKProvider];

true satisfies OfferedRetiredBYOKModelId extends never ? true : never;

const RETIRED_BYOK_MODEL_SUCCESSOR_BY_PROVIDER: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = RETIRED_BYOK_MODEL_SUCCESSORS;

/**
 * The model a stored choice runs on today: the successor of a retired model,
 * otherwise the stored ID unchanged (offered or not; callers still check
 * whether it is offered for their role).
 */
export const resolveCurrentBYOKModelId = ({
  provider,
  modelId,
}: {
  provider: AIProvider;
  modelId: string;
}): string => {
  if (!Object.hasOwn(RETIRED_BYOK_MODEL_SUCCESSOR_BY_PROVIDER, provider)) {
    return modelId;
  }
  const successors = RETIRED_BYOK_MODEL_SUCCESSOR_BY_PROVIDER[provider];
  return successors !== undefined && Object.hasOwn(successors, modelId)
    ? (successors[modelId] ?? modelId)
    : modelId;
};

export type ModelDisplayMetadata = {
  /** Human-readable product name; model names are trademarks and stay untranslated. */
  displayName: string;
  /** Brand mark to show. This may differ from the routing provider. */
  iconProvider: BYOKProvider;
  /**
   * A newer model of the same line, preferably on the same route. A superseded
   * model stays selectable but is never recommended.
   */
  supersededBy?: string;
};

/**
 * The chat model picker's Recommended section: a reviewed, curated list of
 * the latest generation per maker. Benchmarks inform ordering and hints but
 * never pick these. Every route to a listed model qualifies; a listed model
 * must not be superseded (model-lineage.test.ts).
 */
export const RECOMMENDED_CHAT_MODELS = [
  "claude-opus-5-6",
  GPT_63_ASTRA_MODEL_IDS.openai,
  GPT_62_MODEL_IDS.sol.openai,
  // GPT-6.1 has no fast tier yet; GPT-6 Luna is the newest one.
  GPT_6_MODEL_IDS.luna.openai,
  "gemini-4-hydrogen",
] as const satisfies readonly OfferedBYOKModelId[];

/**
 * Presentation metadata for every offered model. Keeping this exhaustive beside
 * the allowlist prevents a newly offered model from leaking a raw provider ID
 * into user-facing pickers. OpenRouter entries deliberately carry their model
 * creator's icon while their routing provider remains available separately.
 */
export const MODEL_DISPLAY_METADATA = {
  "gemini-helium": {
    displayName: "Gemini Helium",
    iconProvider: "google",
  },
  "gemini-4-neon": {
    displayName: "Gemini 4 Neon",
    iconProvider: "google",
  },
  "gemini-4-hydrogen": {
    displayName: "Gemini 4 Hydrogen",
    iconProvider: "google",
  },
  "gemini-4-carbon": {
    displayName: "Gemini 4 Carbon",
    iconProvider: "google",
  },
  "gemini-3.8-flash": {
    displayName: "Gemini 3.8 Flash",
    iconProvider: "google",
  },
  "gemini-3.6-flash": {
    displayName: "Gemini 3.6 Flash",
    iconProvider: "google",
    supersededBy: "gemini-3.8-flash",
  },
  "gemini-3.5-flash-lite": {
    displayName: "Gemini 3.5 Flash Lite",
    iconProvider: "google",
  },
  "gemini-3.1-pro-preview": {
    displayName: "Gemini 3.1 Pro Preview",
    iconProvider: "google",
  },
  "claude-sonnet-5-6": {
    displayName: "Claude Sonnet 5.6",
    iconProvider: "anthropic",
  },
  "claude-sonnet-5-5": {
    displayName: "Claude Sonnet 5.5",
    iconProvider: "anthropic",
    supersededBy: "claude-sonnet-5-6",
  },
  "claude-sonnet-5": {
    displayName: "Claude Sonnet 5",
    iconProvider: "anthropic",
    supersededBy: "claude-sonnet-5-6",
  },
  "claude-fable-5-2": {
    displayName: "Claude Fable 5.2",
    iconProvider: "anthropic",
  },
  "claude-fable-5-1": {
    displayName: "Claude Fable 5.1",
    iconProvider: "anthropic",
    supersededBy: "claude-fable-5-2",
  },
  "claude-fable-5": {
    displayName: "Claude Fable 5",
    iconProvider: "anthropic",
    supersededBy: "claude-fable-5-2",
  },
  "claude-opus-5-6": {
    displayName: "Claude Opus 5.6",
    iconProvider: "anthropic",
  },
  "claude-opus-5-5": {
    displayName: "Claude Opus 5.5",
    iconProvider: "anthropic",
    supersededBy: "claude-opus-5-6",
  },
  "claude-opus-5": {
    displayName: "Claude Opus 5",
    iconProvider: "anthropic",
    supersededBy: "claude-opus-5-6",
  },
  "claude-opus-4-8": {
    displayName: "Claude Opus 4.8",
    iconProvider: "anthropic",
    supersededBy: "claude-opus-5-6",
  },
  "claude-opus-4-7": {
    displayName: "Claude Opus 4.7",
    iconProvider: "anthropic",
    supersededBy: "claude-opus-5-6",
  },
  "claude-sonnet-4-6": {
    displayName: "Claude Sonnet 4.6",
    iconProvider: "anthropic",
    supersededBy: "claude-sonnet-5-6",
  },
  "claude-opus-4-6": {
    displayName: "Claude Opus 4.6",
    iconProvider: "anthropic",
    supersededBy: "claude-opus-5-6",
  },
  "claude-haiku-5-5": {
    displayName: "Claude Haiku 5.5",
    iconProvider: "anthropic",
  },
  "claude-haiku-4-5-20251001": {
    displayName: "Claude Haiku 4.5",
    iconProvider: "anthropic",
    supersededBy: "claude-haiku-5-5",
  },
  [GPT_63_ASTRA_MODEL_IDS.openai]: {
    displayName: "GPT-6.3 Astra",
    iconProvider: "openai",
  },
  [GPT_62_MODEL_IDS.astra.openai]: {
    displayName: "GPT-6.2 Astra",
    iconProvider: "openai",
    supersededBy: GPT_63_ASTRA_MODEL_IDS.openai,
  },
  [GPT_62_MODEL_IDS.sol.openai]: {
    displayName: "GPT-6.2 Sol",
    iconProvider: "openai",
  },
  [GPT_61_MODEL_IDS.sol.openai]: {
    displayName: "GPT-6.1 Sol",
    iconProvider: "openai",
    supersededBy: GPT_62_MODEL_IDS.sol.openai,
  },
  [GPT_61_MODEL_IDS.terra.openai]: {
    displayName: "GPT-6.1 Terra",
    iconProvider: "openai",
  },
  [GPT_6_MODEL_IDS.astra.openai]: {
    displayName: "GPT-6 Astra",
    iconProvider: "openai",
    supersededBy: GPT_63_ASTRA_MODEL_IDS.openai,
  },
  [GPT_6_MODEL_IDS.sol.openai]: {
    displayName: "GPT-6 Sol",
    iconProvider: "openai",
    supersededBy: GPT_62_MODEL_IDS.sol.openai,
  },
  [GPT_6_MODEL_IDS.luna.openai]: {
    displayName: "GPT-6 Luna",
    iconProvider: "openai",
  },
  // `gpt-5.6` is OpenAI's alias for the Sol model. Keep the API alias as the
  // canonical ID while exposing the family member's product name in pickers.
  [GPT_56_MODEL_IDS.sol.openai]: {
    displayName: "GPT-5.6 Sol",
    iconProvider: "openai",
    supersededBy: GPT_62_MODEL_IDS.sol.openai,
  },
  [GPT_56_MODEL_IDS.terra.openai]: {
    displayName: "GPT-5.6 Terra",
    iconProvider: "openai",
    supersededBy: GPT_61_MODEL_IDS.terra.openai,
  },
  [GPT_56_MODEL_IDS.luna.openai]: {
    displayName: "GPT-5.6 Luna",
    iconProvider: "openai",
    supersededBy: GPT_6_MODEL_IDS.luna.openai,
  },
  "gpt-5.5": { displayName: "GPT-5.5", iconProvider: "openai" },
  "gpt-5.4": {
    displayName: "GPT-5.4",
    iconProvider: "openai",
    supersededBy: "gpt-5.5",
  },
  "gpt-5.4-mini": {
    displayName: "GPT-5.4 Mini",
    iconProvider: "openai",
  },
  "gpt-5.2": {
    displayName: "GPT-5.2",
    iconProvider: "openai",
    supersededBy: "gpt-5.5",
  },
  [GPT_63_ASTRA_MODEL_IDS.openrouter]: {
    displayName: "GPT-6.3 Astra",
    iconProvider: "openai",
  },
  [GPT_62_MODEL_IDS.astra.openrouter]: {
    displayName: "GPT-6.2 Astra",
    iconProvider: "openai",
    supersededBy: GPT_63_ASTRA_MODEL_IDS.openrouter,
  },
  [GPT_62_MODEL_IDS.sol.openrouter]: {
    displayName: "GPT-6.2 Sol",
    iconProvider: "openai",
  },
  [GPT_61_MODEL_IDS.sol.openrouter]: {
    displayName: "GPT-6.1 Sol",
    iconProvider: "openai",
    supersededBy: GPT_62_MODEL_IDS.sol.openrouter,
  },
  [GPT_61_MODEL_IDS.terra.openrouter]: {
    displayName: "GPT-6.1 Terra",
    iconProvider: "openai",
  },
  [GPT_6_MODEL_IDS.astra.openrouter]: {
    displayName: "GPT-6 Astra",
    iconProvider: "openai",
    supersededBy: GPT_63_ASTRA_MODEL_IDS.openrouter,
  },
  [GPT_6_MODEL_IDS.sol.openrouter]: {
    displayName: "GPT-6 Sol",
    iconProvider: "openai",
    supersededBy: GPT_62_MODEL_IDS.sol.openrouter,
  },
  [GPT_6_MODEL_IDS.luna.openrouter]: {
    displayName: "GPT-6 Luna",
    iconProvider: "openai",
  },
  [GPT_56_MODEL_IDS.sol.openrouter]: {
    displayName: "GPT-5.6 Sol",
    iconProvider: "openai",
    supersededBy: GPT_62_MODEL_IDS.sol.openrouter,
  },
  [GPT_56_MODEL_IDS.luna.openrouter]: {
    displayName: "GPT-5.6 Luna",
    iconProvider: "openai",
    supersededBy: GPT_6_MODEL_IDS.luna.openrouter,
  },
  [GPT_56_MODEL_IDS.terra.openrouter]: {
    displayName: "GPT-5.6 Terra",
    iconProvider: "openai",
    supersededBy: GPT_61_MODEL_IDS.terra.openrouter,
  },
  "google/gemini-helium": {
    displayName: "Gemini Helium",
    iconProvider: "google",
  },
  "google/gemini-4-neon": {
    displayName: "Gemini 4 Neon",
    iconProvider: "google",
  },
  "google/gemini-4-hydrogen": {
    displayName: "Gemini 4 Hydrogen",
    iconProvider: "google",
  },
  "google/gemini-4-carbon": {
    displayName: "Gemini 4 Carbon",
    iconProvider: "google",
  },
  "google/gemini-3.8-flash": {
    displayName: "Gemini 3.8 Flash",
    iconProvider: "google",
  },
  "google/gemini-3.6-flash": {
    displayName: "Gemini 3.6 Flash",
    iconProvider: "google",
    supersededBy: "google/gemini-3.8-flash",
  },
  "google/gemini-3.5-flash-lite": {
    displayName: "Gemini 3.5 Flash Lite",
    iconProvider: "google",
  },
  "google/gemini-3.1-pro-preview": {
    displayName: "Gemini 3.1 Pro Preview",
    iconProvider: "google",
  },
  "anthropic/claude-haiku-5.5": {
    displayName: "Claude Haiku 5.5",
    iconProvider: "anthropic",
  },
  "anthropic/claude-opus-5.6": {
    displayName: "Claude Opus 5.6",
    iconProvider: "anthropic",
  },
  "anthropic/claude-sonnet-5.6": {
    displayName: "Claude Sonnet 5.6",
    iconProvider: "anthropic",
  },
  "anthropic/claude-sonnet-5.5": {
    displayName: "Claude Sonnet 5.5",
    iconProvider: "anthropic",
    supersededBy: "anthropic/claude-sonnet-5.6",
  },
  "anthropic/claude-sonnet-5": {
    displayName: "Claude Sonnet 5",
    iconProvider: "anthropic",
    supersededBy: "anthropic/claude-sonnet-5.6",
  },
  "anthropic/claude-opus-5": {
    displayName: "Claude Opus 5",
    iconProvider: "anthropic",
    supersededBy: "anthropic/claude-opus-5.6",
  },
  "anthropic/claude-opus-4.8": {
    displayName: "Claude Opus 4.8",
    iconProvider: "anthropic",
    supersededBy: "anthropic/claude-opus-5.6",
  },
  "anthropic/claude-sonnet-4.6": {
    displayName: "Claude Sonnet 4.6",
    iconProvider: "anthropic",
    supersededBy: "anthropic/claude-sonnet-5.6",
  },
  "openai/gpt-5.5": { displayName: "GPT-5.5", iconProvider: "openai" },
  "openai/gpt-5.4-mini": {
    displayName: "GPT-5.4 Mini",
    iconProvider: "openai",
  },
  "us.anthropic.claude-sonnet-4-5-20250929-v1:0": {
    displayName: "Claude Sonnet 4.5",
    iconProvider: "anthropic",
    supersededBy: "claude-sonnet-5-6",
  },
  "us.anthropic.claude-haiku-5-5": {
    displayName: "Claude Haiku 5.5",
    iconProvider: "anthropic",
  },
  "us.anthropic.claude-haiku-4-5-20251001-v1:0": {
    displayName: "Claude Haiku 4.5",
    iconProvider: "anthropic",
    supersededBy: "us.anthropic.claude-haiku-5-5",
  },
  "us.amazon.nova-pro-v1:0": {
    displayName: "Amazon Nova Pro",
    iconProvider: "bedrock",
  },
  "us.amazon.nova-lite-v1:0": {
    displayName: "Amazon Nova Lite",
    iconProvider: "bedrock",
  },
  "us.amazon.nova-micro-v1:0": {
    displayName: "Amazon Nova Micro",
    iconProvider: "bedrock",
  },
  "openai.gpt-oss-120b-1:0": {
    displayName: "GPT OSS 120B",
    iconProvider: "openai",
  },
  "openai.gpt-oss-20b-1:0": {
    displayName: "GPT OSS 20B",
    iconProvider: "openai",
  },
  "mistralai/mistral-5-flash": {
    displayName: "Mistral 5 Flash",
    iconProvider: "mistral",
  },
  "mistralai/mistral-5-nano": {
    displayName: "Mistral 5 Nano",
    iconProvider: "mistral",
  },
  "mistral-5-flash": {
    displayName: "Mistral 5 Flash",
    iconProvider: "mistral",
  },
  "mistral-5-nano": {
    displayName: "Mistral 5 Nano",
    iconProvider: "mistral",
  },
  "mistral-large-4": {
    displayName: "Mistral Large 4",
    iconProvider: "mistral",
  },
  "mistral-large-latest": {
    displayName: "Mistral Large",
    iconProvider: "mistral",
  },
  "mistral-small-latest": {
    displayName: "Mistral Small",
    iconProvider: "mistral",
  },
} as const satisfies Record<OfferedBYOKModelId, ModelDisplayMetadata>;

const MODEL_DISPLAY_METADATA_BY_ID: Readonly<
  Record<string, ModelDisplayMetadata>
> = MODEL_DISPLAY_METADATA;

export const getModelDisplayMetadata = (
  modelId: string,
): ModelDisplayMetadata | null =>
  MODEL_DISPLAY_METADATA_BY_ID[normalizeModelCatalogId(modelId)] ?? null;

/**
 * Offered models whose provider API accepts PDF/file content. Generated from
 * live models.dev input modalities plus dated, reviewed source corrections;
 * the nightly upstream check rejects drift.
 */
export const BYOK_DOCUMENT_INPUT_MODEL_OPTIONS = MODEL_DOCUMENT_INPUT_OPTIONS;

export { MODEL_IMAGE_INPUT_CAPABILITIES } from "./capabilities.gen";

const IMAGE_INPUT_BY_PROVIDER: Record<
  BYOKProvider,
  Readonly<Record<string, ImageInputCapability>>
> = MODEL_IMAGE_INPUT_CAPABILITIES;

/** Unoffered IDs have no entry; offered IDs explicitly include unknown. */
export const getModelImageInputCapability = ({
  provider,
  modelId,
}: {
  provider: BYOKProvider;
  modelId: string;
}): ImageInputCapability | undefined => {
  const capabilities = IMAGE_INPUT_BY_PROVIDER[provider];
  const normalized = normalizeModelCatalogId(modelId);
  return Object.hasOwn(capabilities, normalized)
    ? capabilities[normalized]
    : undefined;
};

export const isBYOKProviderRoleSupported = ({
  provider,
  role,
}: {
  provider: BYOKProvider;
  role: ModelOverrideGroup;
}): boolean =>
  role !== "pdf" || BYOK_DOCUMENT_INPUT_MODEL_OPTIONS[provider].length > 0;

export const isBYOKModelRoleSupported = ({
  provider,
  modelId,
  role,
}: {
  provider: BYOKProvider;
  modelId: string;
  role: ModelOverrideGroup;
}): boolean => {
  if (role !== "pdf") {
    return true;
  }
  const supportedModels: readonly string[] =
    BYOK_DOCUMENT_INPUT_MODEL_OPTIONS[provider];
  return supportedModels.includes(modelId);
};

/**
 * Models whose provider adapter can receive a PDF `document` content part in a
 * chat turn without throwing. This is a narrower, runtime question than the
 * pdf ROLE (`BYOK_DOCUMENT_INPUT_MODEL_OPTIONS`, which curates model selection
 * for PDF-processing flows): it only asks "will the chat stream survive this
 * attachment." The Mistral text adapter maps PDF `document` parts to
 * `document_url`, so its
 * vision models accept PDF attachments even though Mistral is deliberately not
 * offered as a pdf-role provider. Mistral's `document_url` takes PDF but NOT
 * textual documents (docx/txt/csv/md), so those still gate on
 * `BYOK_DOCUMENT_INPUT_MODEL_OPTIONS` (which excludes Mistral). Superset
 * invariant: every pdf-role document model also accepts a PDF chat attachment.
 */
export const CHAT_PDF_ATTACHMENT_MODEL_OPTIONS = {
  ...BYOK_DOCUMENT_INPUT_MODEL_OPTIONS,
  mistral: [
    "mistral-5-flash",
    "mistral-5-nano",
    "mistral-large-4",
    "mistral-small-latest",
  ],
} as const satisfies {
  [TProvider in BYOKProvider]: readonly BYOKModelIdByProvider[TProvider][];
};

export const isChatPdfAttachmentModelSupported = ({
  provider,
  modelId,
}: {
  provider: BYOKProvider;
  modelId: string;
}): boolean => {
  const supportedModels: readonly string[] =
    CHAT_PDF_ATTACHMENT_MODEL_OPTIONS[provider];
  return supportedModels.includes(modelId);
};

/**
 * Whether a model id is currently offered for this provider+role: it
 * must be in the curated catalog for the provider AND satisfy the
 * role's input-modality constraint (PDF needs a document-capable
 * model). This is the runtime allowlist, so a model dropped by a
 * catalog bump stops being valid here even though it is still a
 * non-empty string in a stored org config.
 */
const isOfferedBYOKModelForRole = ({
  provider,
  modelId,
  role,
}: {
  provider: BYOKProvider;
  modelId: string;
  role: ModelOverrideGroup;
}): boolean => {
  const offered: readonly string[] = BYOK_MODEL_OPTIONS[provider];
  return (
    offered.includes(modelId) &&
    isBYOKModelRoleSupported({ provider, modelId, role })
  );
};

/**
 * Keep a supported override (a retired one reads as its successor), otherwise
 * use that provider's task default.
 */
export const resolveWorkingBYOKModelForTask = ({
  provider,
  modelId,
  task,
}: {
  provider: BYOKProvider;
  modelId: string;
  task: ModelTask;
}): string | null => {
  const role = MODEL_TASK_OVERRIDE_GROUP[task];
  const currentModelId = resolveCurrentBYOKModelId({ provider, modelId });
  if (isOfferedBYOKModelForRole({ provider, modelId: currentModelId, role })) {
    return currentModelId;
  }
  const fallback = resolveDefaultModel({ task, orgProviders: [provider] });
  return fallback?.modelId ?? null;
};

/**
 * Canonical reasoning-effort ladder, ordered weakest to strongest.
 * Union of every effort keyword the offered providers accept; no
 * single model accepts all of them, which is exactly why the
 * generated per-model `MODEL_REASONING_EFFORTS` exists.
 */
export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

const resolvedReasoningEffortSchema = v.pipe(
  v.picklist(REASONING_EFFORTS),
  v.brand("ResolvedReasoningEffort"),
);

/**
 * A reasoning effort proven to be accepted by the model it targets.
 * Only `resolveReasoningEffort` can produce this type, so option
 * builders cannot hand a provider a literal effort the model rejects
 * (e.g. `"none"` to a model whose reasoning cannot be disabled) —
 * that mistake now fails typecheck instead of 502-ing at runtime.
 */
export type ResolvedReasoningEffort = v.InferOutput<
  typeof resolvedReasoningEffortSchema
>;

// Per-model capability maps are generated from models.dev; see
// capabilities.gen.ts (regenerate with `bun --filter @stll/ai-catalog
// gen:capabilities`).
export {
  MODEL_DEFAULT_REASONING_EFFORTS,
  MODEL_OUTPUT_TOKEN_LIMITS,
  MODEL_REASONING_EFFORTS,
  MODEL_TEMPERATURE_POLICIES,
} from "./capabilities.gen";

type OfferedFirstPartyModelId =
  (typeof BYOK_MODEL_OPTIONS)[FirstPartyModelProvider][number];

/**
 * Providers whose catalog is served on the platform's own credentials
 * (no public first-party catalog). Their offered ids must be rated the
 * same as first-party ids: instance-key dispatch refuses unrated
 * models, so a missing rate here bricks the model, and consumption
 * accounting cannot price it either way.
 */
type PlatformModelProvider = {
  [
    TProvider in TanStackAIProvider
  ]: (typeof MODEL_CATALOG_PROVIDER_KIND)[TProvider] extends "platform"
    ? TProvider
    : never;
}[TanStackAIProvider];

type OfferedPlatformModelId =
  (typeof BYOK_MODEL_OPTIONS)[PlatformModelProvider][number];

/**
 * Underlying ids of the offered aggregator models, mirroring the
 * runtime `OPENROUTER_UNDERLYING_MODEL_ID_BY_ID` strip so an offered
 * aggregator model whose underlying id is unrated fails typecheck
 * instead of failing at dispatch.
 */
type NormalizedCatalogId<TId extends string> =
  TId extends keyof typeof MODEL_CATALOG_ID_ALIASES
    ? (typeof MODEL_CATALOG_ID_ALIASES)[TId]
    : TId;

/** Derived, not hand-listed: a new aggregator joins the check by kind. */
type AggregatorModelProvider = {
  [
    TProvider in TanStackAIProvider
  ]: (typeof MODEL_CATALOG_PROVIDER_KIND)[TProvider] extends "aggregator"
    ? TProvider
    : never;
}[TanStackAIProvider];

type OfferedAggregatorUnderlyingModelId =
  (typeof BYOK_MODEL_OPTIONS)[AggregatorModelProvider][number] extends infer TId extends
    string
    ? TId extends `${string}/${infer TUnderlying}`
      ? NormalizedCatalogId<TUnderlying>
      : NormalizedCatalogId<TId>
    : never;

type RequiredModelRateId =
  | OfferedAggregatorUnderlyingModelId
  | OfferedFirstPartyModelId
  | OfferedPlatformModelId
  | keyof typeof RETAINED_MODELS_DEV_RATE_ENTRIES;

/**
 * Provider-native IDs that are exact aliases of an offered catalog ID.
 * Every metadata lookup normalizes here, so instance/dev overrides cannot
 * bypass rates or capabilities and duplicated alias rows cannot drift apart.
 */
export const MODEL_CATALOG_ID_ALIASES = {
  "gpt-5.6-sol": "gpt-5.6",
  // Aggregator listings use the dotted marketing forms; the catalog's
  // canonical ids are the dashed API forms.
  "claude-opus-4.8": "claude-opus-4-8",
  "claude-haiku-5.5": "claude-haiku-5-5",
  "claude-opus-5.6": "claude-opus-5-6",
  "claude-sonnet-5.6": "claude-sonnet-5-6",
  "claude-sonnet-5.5": "claude-sonnet-5-5",
  "claude-sonnet-4.6": "claude-sonnet-4-6",
} as const satisfies Readonly<Record<string, OfferedFirstPartyModelId>>;

const MODEL_CATALOG_ID_ALIAS_TARGET_BY_ID: Readonly<Record<string, string>> =
  MODEL_CATALOG_ID_ALIASES;

export const normalizeModelCatalogId = (modelId: string): string =>
  Object.hasOwn(MODEL_CATALOG_ID_ALIAS_TARGET_BY_ID, modelId)
    ? (MODEL_CATALOG_ID_ALIAS_TARGET_BY_ID[modelId] ?? modelId)
    : modelId;

type TemperatureEmittingModelId = {
  [
    TModelId in keyof typeof MODEL_TEMPERATURE_POLICIES
  ]: (typeof MODEL_TEMPERATURE_POLICIES)[TModelId] extends "emit"
    ? TModelId
    : never;
}[keyof typeof MODEL_TEMPERATURE_POLICIES];

// A model may emit `temperature` only on a provider whose endpoint accepts
// the field (`PROVIDER_SAMPLING_FIELDS`).
true satisfies [
  Extract<
    TemperatureEmittingModelId,
    BYOKModelIdByProvider[Exclude<
      BYOKProvider,
      ProviderAcceptingSamplingField<"temperature">
    >]
  >,
] extends [never]
  ? true
  : never;

const MODEL_TEMPERATURE_POLICY_BY_ID: Readonly<
  Record<string, TemperaturePolicy>
> = MODEL_TEMPERATURE_POLICIES;

/**
 * Whether stella should emit a `temperature` override for this model.
 * This is deliberately stricter than provider acceptance: deprecated
 * parameters that are accepted but ignored resolve to `false`. Unknown ids
 * also resolve to `false` (send nothing; provider default). Callers must
 * never index `MODEL_TEMPERATURE_POLICIES` directly with
 * a runtime string.
 */
export const shouldEmitTemperature = (modelId: string): boolean =>
  MODEL_TEMPERATURE_POLICY_BY_ID[normalizeModelCatalogId(modelId)] === "emit";

const MODEL_RELEASE_DATE_BY_ID: Readonly<Record<string, string | null>> =
  MODEL_RELEASE_DATES;

/**
 * The ISO day a model was released, or null when the provider published none
 * or the catalog does not list the id.
 */
export const getModelReleaseDate = (modelId: string): string | null => {
  const id = normalizeModelCatalogId(modelId);
  return Object.hasOwn(MODEL_RELEASE_DATE_BY_ID, id)
    ? (MODEL_RELEASE_DATE_BY_ID[id] ?? null)
    : null;
};

const MODEL_OUTPUT_TOKEN_LIMIT_BY_ID: Readonly<Record<string, number>> =
  MODEL_OUTPUT_TOKEN_LIMITS;

/**
 * The most output tokens one response of `modelId` may carry, from the
 * catalog. `undefined` for an id the catalog does not list (a deployment
 * override, a dev model): the catalog knows nothing about it, so callers leave
 * the allowance to the provider rather than guess one. Callers must never
 * index `MODEL_OUTPUT_TOKEN_LIMITS` directly with a runtime string.
 */
export const getOutputTokenLimit = (modelId: string): number | undefined =>
  MODEL_OUTPUT_TOKEN_LIMIT_BY_ID[normalizeModelCatalogId(modelId)];

/**
 * Whether a model accepts tool use on a streaming request.
 *
 * Every tool-carrying request stella sends is a stream, and structured
 * output is a forced tool call, so `"unsupported"` withdraws both: the
 * provider answers such a request with a fatal stream error rather than a
 * degraded result. models.dev does not publish this, so the map is
 * hand-declared here rather than in the generated `capabilities.gen.ts`,
 * and it is total over the offered catalog: a new model forces a decision.
 *
 * Consumers must go through `supportsStreamingToolUse`.
 */
export const MODEL_STREAMING_TOOL_USE = {
  "anthropic/claude-haiku-5.5": "supported",
  "us.anthropic.claude-haiku-5-5": "supported",
  "claude-haiku-5-5": "supported",
  "gemini-helium": "supported",
  "gemini-4-neon": "supported",
  "gemini-4-hydrogen": "supported",
  "gemini-4-carbon": "supported",
  "gemini-3.8-flash": "supported",
  "gemini-3.6-flash": "supported",
  "gemini-3.5-flash-lite": "supported",
  "gemini-3.1-pro-preview": "supported",
  [GPT_63_ASTRA_MODEL_IDS.openrouter]: "supported",
  "openai/gpt-6.2-astra": "supported",
  "openai/gpt-6.2-sol": "supported",
  "openai/gpt-6.1-sol": "supported",
  "openai/gpt-6.1-terra": "supported",
  "openai/gpt-6-astra": "supported",
  "openai/gpt-6-sol": "supported",
  "openai/gpt-6-luna": "supported",
  "openai/gpt-5.6-sol": "supported",
  "openai/gpt-5.6-terra": "supported",
  "openai/gpt-5.6-luna": "supported",
  "google/gemini-helium": "supported",
  "google/gemini-4-neon": "supported",
  "google/gemini-4-hydrogen": "supported",
  "google/gemini-4-carbon": "supported",
  "google/gemini-3.8-flash": "supported",
  "google/gemini-3.6-flash": "supported",
  "google/gemini-3.5-flash-lite": "supported",
  "google/gemini-3.1-pro-preview": "supported",
  "anthropic/claude-opus-5.6": "supported",
  "anthropic/claude-sonnet-5.6": "supported",
  "anthropic/claude-sonnet-5.5": "supported",
  "anthropic/claude-sonnet-5": "supported",
  "anthropic/claude-opus-5": "supported",
  "anthropic/claude-opus-4.8": "supported",
  "anthropic/claude-sonnet-4.6": "supported",
  "openai/gpt-5.5": "supported",
  "openai/gpt-5.4-mini": "supported",
  [GPT_63_ASTRA_MODEL_IDS.openai]: "supported",
  "gpt-6.2-astra": "supported",
  "gpt-6.2-sol": "supported",
  "gpt-6.1-sol": "supported",
  "gpt-6.1-terra": "supported",
  "gpt-6-astra": "supported",
  "gpt-6-sol": "supported",
  "gpt-6-luna": "supported",
  "gpt-5.6": "supported",
  "gpt-5.6-terra": "supported",
  "gpt-5.6-luna": "supported",
  "gpt-5.5": "supported",
  "gpt-5.4": "supported",
  "gpt-5.4-mini": "supported",
  "gpt-5.2": "supported",
  "claude-sonnet-5-6": "supported",
  "claude-sonnet-5-5": "supported",
  "claude-sonnet-5": "supported",
  "claude-fable-5-2": "supported",
  "claude-fable-5-1": "supported",
  "claude-fable-5": "supported",
  "claude-opus-5-6": "supported",
  "claude-opus-5-5": "supported",
  "claude-opus-5": "supported",
  "claude-opus-4-8": "supported",
  "claude-opus-4-7": "supported",
  "claude-sonnet-4-6": "supported",
  "claude-opus-4-6": "supported",
  "claude-haiku-4-5-20251001": "supported",
  "us.anthropic.claude-sonnet-4-5-20250929-v1:0": "supported",
  "us.anthropic.claude-haiku-4-5-20251001-v1:0": "supported",
  "us.amazon.nova-pro-v1:0": "supported",
  "us.amazon.nova-lite-v1:0": "supported",
  "us.amazon.nova-micro-v1:0": "supported",
  "openai.gpt-oss-120b-1:0": "supported",
  "openai.gpt-oss-20b-1:0": "supported",
  "mistralai/mistral-5-flash": "supported",
  "mistralai/mistral-5-nano": "supported",
  "mistral-5-flash": "supported",
  "mistral-5-nano": "supported",
  "mistral-large-4": "supported",
  "mistral-large-latest": "supported",
  "mistral-small-latest": "supported",
} as const satisfies Record<OfferedBYOKModelId, StreamingToolUseSupport>;

/**
 * Streaming tool-use support for models no longer offered that a deployment
 * override or a dev model id can still select. Total over
 * `RETAINED_MODELS_DEV_RATE_ENTRIES`, so retaining a model forces a decision
 * rather than falling through to the supported default for unlisted ids.
 */
const RETAINED_MODEL_STREAMING_TOOL_USE = {
  "gemini-2.5-flash": "supported",
  "gemini-2.5-pro": "supported",
  "gpt-4o-mini": "supported",
  "gpt-4o": "supported",
  "us.deepseek.r1-v1:0": "unsupported",
} as const satisfies Record<
  keyof typeof RETAINED_MODELS_DEV_RATE_ENTRIES,
  StreamingToolUseSupport
>;

const MODEL_STREAMING_TOOL_USE_BY_ID: Readonly<
  Record<string, StreamingToolUseSupport>
> = { ...RETAINED_MODEL_STREAMING_TOOL_USE, ...MODEL_STREAMING_TOOL_USE };

/**
 * Whether stella may send tools (or a structured-output schema) to this
 * model on a streaming request. Unlisted ids resolve to `true`: custom
 * deployments and env overrides are overwhelmingly tool-capable, and
 * withdrawing tools from an uncatalogued model would silently strip the
 * agent loop rather than fail where it can be seen.
 */
export const supportsStreamingToolUse = (modelId: string): boolean =>
  MODEL_STREAMING_TOOL_USE_BY_ID[normalizeModelCatalogId(modelId)] !==
  "unsupported";

const MODEL_REASONING_EFFORTS_BY_ID: Readonly<
  Record<string, readonly ReasoningEffort[] | null>
> = MODEL_REASONING_EFFORTS;

/**
 * Declared reasoning-effort values for a model ID, or `null` when the
 * model has no effort control or is not catalogued (custom deployments,
 * env overrides). Callers must never index `MODEL_REASONING_EFFORTS`
 * directly with a runtime string.
 */
export const getModelReasoningEfforts = (
  modelId: string,
): readonly ReasoningEffort[] | null =>
  MODEL_REASONING_EFFORTS_BY_ID[normalizeModelCatalogId(modelId)] ?? null;

const ANTHROPIC_THINKING_FORMS_BY_ID: Readonly<
  Record<string, AnthropicThinkingSupport["form"]>
> = ANTHROPIC_THINKING_FORMS;

/** How a Claude model takes thinking, or null for any other model. */
export const getAnthropicThinkingSupport = (
  modelId: string,
): AnthropicThinkingSupport | null => {
  const normalized = normalizeModelCatalogId(modelId);
  const form = Object.hasOwn(ANTHROPIC_THINKING_FORMS_BY_ID, normalized)
    ? ANTHROPIC_THINKING_FORMS_BY_ID[normalized]
    : undefined;
  if (form === undefined) {
    return null;
  }
  return form === "budget"
    ? { form, canTurnOff: true }
    : {
        form,
        canTurnOff:
          getModelReasoningEfforts(normalized)?.includes("none") === true,
      };
};

const MODEL_DEFAULT_REASONING_EFFORTS_BY_ID: Readonly<
  Record<string, ReasoningEffort | null>
> = MODEL_DEFAULT_REASONING_EFFORTS;

/**
 * Concrete provider-default effort published for a model, or null when the
 * provider exposes no named default. Unknown ids also resolve to null.
 */
export const getModelDefaultReasoningEffort = (
  modelId: string,
): ReasoningEffort | null =>
  MODEL_DEFAULT_REASONING_EFFORTS_BY_ID[normalizeModelCatalogId(modelId)] ??
  null;

// Sole constructor of the ResolvedReasoningEffort brand; every call
// site below has already established membership in the model's
// declared effort set, and the parse revalidates it at runtime.
const asResolvedReasoningEffort = (
  effort: ReasoningEffort,
): ResolvedReasoningEffort => v.parse(resolvedReasoningEffortSchema, effort);

export type ResolveReasoningEffortOptions = {
  modelId: string;
  requested: ReasoningEffort;
};

/**
 * Clamp a requested reasoning effort into the target model's declared
 * capability.
 *
 * - Unknown model or no effort control → `null` (send no effort at
 *   all; the provider default is the only universally safe choice).
 * - Requested value supported → returned unchanged.
 * - Otherwise → the supported value nearest on `REASONING_EFFORTS`,
 *   preferring the weaker side on ties, so a "none" request against a
 *   reasoning-mandatory model degrades to its weakest tier instead of
 *   erroring, and requests above the model's ceiling clamp down to it.
 */
export const resolveReasoningEffort = ({
  modelId,
  requested,
}: ResolveReasoningEffortOptions): ResolvedReasoningEffort | null => {
  const efforts = getModelReasoningEfforts(modelId);
  const weakest = efforts?.at(0);
  if (efforts === null || weakest === undefined) {
    return null;
  }
  if (efforts.includes(requested)) {
    return asResolvedReasoningEffort(requested);
  }
  const requestedRank = REASONING_EFFORTS.indexOf(requested);
  let nearest: ReasoningEffort = weakest;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const effort of efforts) {
    const distance = Math.abs(
      REASONING_EFFORTS.indexOf(effort) - requestedRank,
    );
    if (
      distance < nearestDistance ||
      (distance === nearestDistance &&
        REASONING_EFFORTS.indexOf(effort) < REASONING_EFFORTS.indexOf(nearest))
    ) {
      nearest = effort;
      nearestDistance = distance;
    }
  }
  return asResolvedReasoningEffort(nearest);
};

/** The `chat({ reasoning })` level (`ReasoningLevel` in `@tanstack/ai`)
 *  under which a TanStack AI adapter sends each effort. */
const ADAPTER_REASONING_LEVEL_BY_EFFORT = {
  none: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} as const satisfies Record<ReasoningEffort, string>;

export type AdapterReasoningLevel =
  (typeof ADAPTER_REASONING_LEVEL_BY_EFFORT)[ReasoningEffort];

/**
 * A model's reasoning data in the shape a TanStack AI text adapter reads
 * from its model table (`ModelReasoning` in `@tanstack/ai`): the effort
 * each supported level sends. Efforts take no token budget.
 */
export type AdapterReasoning = {
  readonly levels: Readonly<
    Partial<Record<AdapterReasoningLevel, ReasoningEffort>>
  >;
  readonly budget: false;
};

/** The providers whose adapters map `chat({ reasoning })` onto an effort. */
export const ADAPTER_REASONING_PROVIDERS = [
  "openai",
  "openrouter",
  "google",
] as const satisfies readonly BYOKProvider[];

export type AdapterReasoningProvider =
  (typeof ADAPTER_REASONING_PROVIDERS)[number];

/**
 * The reasoning data the `provider` adapter needs for a model the catalog
 * offers there, built from the model's reviewed efforts, so an offered model
 * the adapter does not list still sends the reasoning `chat()` asks for;
 * `false` for an offered model without reasoning control. `undefined` for any
 * other id, which keeps the adapter's own table.
 */
export const getAdapterReasoning = ({
  provider,
  modelId,
}: {
  provider: AdapterReasoningProvider;
  modelId: string;
}): AdapterReasoning | false | undefined => {
  const offered: readonly string[] = BYOK_MODEL_OPTIONS[provider];
  if (!offered.includes(modelId)) {
    return undefined;
  }
  const efforts = getModelReasoningEfforts(modelId);
  if (efforts === null || efforts.length === 0) {
    return false;
  }
  return {
    levels: Object.fromEntries(
      efforts.map((effort) => [
        ADAPTER_REASONING_LEVEL_BY_EFFORT[effort],
        effort,
      ]),
    ),
    budget: false,
  };
};

export { MODEL_RATES };

const MODEL_RATES_BY_ID: Readonly<Record<string, ModelRate>> =
  MODEL_RATES satisfies Readonly<Record<RequiredModelRateId, ModelRate>>;

const OPENROUTER_UNDERLYING_MODEL_ID_BY_ID: Readonly<Record<string, string>> =
  Object.fromEntries(
    BYOK_MODEL_OPTIONS.openrouter.map((modelId) => [
      modelId,
      modelId.slice(modelId.indexOf("/") + 1),
    ]),
  );

export const getModelRate = (modelId: string): ModelRate | undefined => {
  const normalizedModelId = normalizeModelCatalogId(modelId);
  const exactRate = MODEL_RATES_BY_ID[normalizedModelId];
  if (exactRate !== undefined) {
    return exactRate;
  }
  const underlyingModelId =
    OPENROUTER_UNDERLYING_MODEL_ID_BY_ID[normalizedModelId];
  return underlyingModelId === undefined
    ? undefined
    : MODEL_RATES_BY_ID[normalizeModelCatalogId(underlyingModelId)];
};

/**
 * Documented input context-window sizes (in tokens) per model ID.
 *
 * Keys are the canonical model IDs stella resolves for the provider
 * adapters (the same forms used in `MODEL_RATES`, `BYOK_MODEL_OPTIONS`,
 * and the task defaults ledger, including OpenRouter provider-prefixed slugs and
 * AWS Bedrock IDs). Values are the providers' publicly documented input
 * windows; where a provider offers a larger beta window we intentionally
 * take the conservative default (e.g. Claude's standard 200K rather than
 * the 1M beta) so context budgeting never overpromises.
 *
 * Consumers must go through `getContextWindowTokens`, which falls back to
 * `DEFAULT_CONTEXT_WINDOW_TOKENS` for any unlisted ID. Unlike
 * `MODEL_RATES`, the nightly `model-catalog-upstream` check does not
 * validate this map, so an unknown model degrades to the conservative
 * default rather than failing CI.
 */
export const CONTEXT_WINDOW_TOKENS = {
  "anthropic/claude-haiku-5.5": 1_000_000,
  "us.anthropic.claude-haiku-5-5": 1_000_000,
  "claude-haiku-5-5": 1_000_000,
  // Google Gemini: 1M-token input window across the current lineup.
  "gemini-2.5-flash": 1_048_576,
  "gemini-2.5-pro": 1_048_576,
  "gemini-3.5-flash-lite": 1_048_576,
  "gemini-3.6-flash": 1_048_576,
  "gemini-3.8-flash": 1_048_576,
  "gemini-helium": 1_048_576,
  "gemini-4-neon": 1_048_576,
  "gemini-4-hydrogen": 1_048_576,
  "gemini-4-carbon": 1_048_576,
  "gemini-3.1-pro-preview": 1_048_576,
  // OpenAI: GPT-4o family 128K; GPT-5 varies by generation.
  "gpt-4o-mini": 128_000,
  "gpt-4o": 128_000,
  "gpt-5.2": 400_000,
  "gpt-5.4-mini": 400_000,
  "gpt-5.4": 400_000,
  "gpt-5.5": 400_000,
  [GPT_63_ASTRA_MODEL_IDS.openai]: 922_000,
  "gpt-6.2-astra": 922_000,
  "gpt-6.2-sol": 922_000,
  "gpt-6.1-sol": 922_000,
  "gpt-6.1-terra": 922_000,
  "gpt-6-astra": 922_000,
  "gpt-6-sol": 922_000,
  "gpt-6-luna": 922_000,
  "gpt-5.6": 922_000,
  "gpt-5.6-luna": 922_000,
  "gpt-5.6-terra": 922_000,
  // Anthropic Claude: 200K through Claude 4; Sonnet 5, Sonnet 5.5, Opus 5,
  // Opus 5.5, Fable 5.1, and Fable 5.2 expose 1M.
  "claude-haiku-4-5-20251001": 200_000,
  "claude-sonnet-4-6": 200_000,
  "claude-sonnet-5": 1_000_000,
  "claude-sonnet-5-6": 1_000_000,
  "claude-sonnet-5-5": 1_000_000,
  "claude-opus-4-6": 200_000,
  "claude-opus-4-7": 200_000,
  "claude-opus-4-8": 200_000,
  "claude-opus-5": 1_000_000,
  "claude-opus-5-6": 1_000_000,
  "claude-opus-5-5": 1_000_000,
  "claude-fable-5": 200_000,
  "claude-fable-5-1": 1_000_000,
  "claude-fable-5-2": 1_000_000,
  // Mistral: 128K across the offered text/vision models; Large 4 is 512K.
  "mistral-small-latest": 128_000,
  "mistral-large-4": 524_288,
  "mistral-5-flash": 1_048_576,
  "mistral-5-nano": 1_048_576,
  "mistral-large-latest": 128_000,
  "mistral-medium-3-5": 128_000,
  "magistral-small-latest": 128_000,
  // OpenRouter provider-prefixed slugs mirror their upstream windows.
  "google/gemini-helium": 1_048_576,
  "google/gemini-4-neon": 1_048_576,
  "google/gemini-4-hydrogen": 1_048_576,
  "google/gemini-4-carbon": 1_048_576,
  "google/gemini-3.8-flash": 1_048_576,
  "google/gemini-3.6-flash": 1_048_576,
  "google/gemini-3.5-flash-lite": 1_048_576,
  "google/gemini-3.1-pro-preview": 1_048_576,
  "mistralai/mistral-5-flash": 1_048_576,
  "mistralai/mistral-5-nano": 1_048_576,
  "anthropic/claude-opus-5.6": 1_000_000,
  "anthropic/claude-sonnet-5.6": 1_000_000,
  "anthropic/claude-sonnet-5.5": 1_000_000,
  "anthropic/claude-sonnet-5": 1_000_000,
  "anthropic/claude-opus-5": 1_000_000,
  "anthropic/claude-opus-4.8": 200_000,
  "anthropic/claude-sonnet-4.6": 200_000,
  [GPT_63_ASTRA_MODEL_IDS.openrouter]: 922_000,
  "openai/gpt-6.2-astra": 922_000,
  "openai/gpt-6.2-sol": 922_000,
  "openai/gpt-6.1-sol": 922_000,
  "openai/gpt-6.1-terra": 922_000,
  "openai/gpt-6-astra": 922_000,
  "openai/gpt-6-sol": 922_000,
  "openai/gpt-6-luna": 922_000,
  "openai/gpt-5.6-sol": 922_000,
  "openai/gpt-5.6-luna": 922_000,
  "openai/gpt-5.6-terra": 922_000,
  "openai/gpt-5.5": 400_000,
  "openai/gpt-5.4-mini": 400_000,
  // AWS Bedrock IDs.
  "us.anthropic.claude-sonnet-4-5-20250929-v1:0": 200_000,
  "us.anthropic.claude-haiku-4-5-20251001-v1:0": 200_000,
  "us.amazon.nova-pro-v1:0": 300_000, // Nova Pro/Lite: 300K input.
  "us.amazon.nova-lite-v1:0": 300_000,
  "us.amazon.nova-micro-v1:0": 128_000, // Nova Micro: 128K input.
  "openai.gpt-oss-120b-1:0": 128_000, // gpt-oss on Bedrock: 128K.
  "openai.gpt-oss-20b-1:0": 128_000,
  // Retired from the picker; deployment overrides can still select it.
  "us.deepseek.r1-v1:0": 128_000, // DeepSeek-R1: 128K.
} as const satisfies Readonly<Record<string, number>>;

type ModelRateWithoutContextWindow = Exclude<
  keyof typeof MODEL_RATES,
  keyof typeof CONTEXT_WINDOW_TOKENS
>;

true satisfies ModelRateWithoutContextWindow extends never ? true : never;

const CONTEXT_WINDOW_TOKENS_BY_ID: Readonly<Record<string, number>> =
  CONTEXT_WINDOW_TOKENS;

/**
 * Conservative window assumed for any model ID absent from
 * `CONTEXT_WINDOW_TOKENS` (custom deployments, OpenAI-compatible
 * endpoints, brand-new IDs not yet catalogued).
 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;

/**
 * Documented input context window for a model ID, or the conservative
 * default for unlisted IDs. Callers must never index
 * `CONTEXT_WINDOW_TOKENS` directly.
 */
export const getContextWindowTokens = (modelId: string): number =>
  CONTEXT_WINDOW_TOKENS_BY_ID[normalizeModelCatalogId(modelId)] ??
  DEFAULT_CONTEXT_WINDOW_TOKENS;
export const DECISION_MODEL_PROVIDERS = ["typesafe", "openai"] as const;
export type DecisionModelProvider = (typeof DECISION_MODEL_PROVIDERS)[number];

export const DECISION_MODEL_CATALOG = {
  typesafe: { label: "TypeSafe", defaultModelId: "jev-latest" },
  openai: { label: "OpenAI", defaultModelId: "gpt-6-luna" },
} as const satisfies Record<
  DecisionModelProvider,
  { label: string; defaultModelId: string }
>;

export {
  COMBINED_TOOLS_AND_SCHEMA,
  COMBINED_TOOLS_AND_SCHEMA_PROVIDERS,
  getCombinedToolsAndSchema,
  getOpenAIMidConversationChannels,
  getOpenRouterJsonObjectOnly,
  OPENAI_MID_CONVERSATION_CHANNELS,
  OPENROUTER_JSON_OBJECT_ONLY,
} from "./adapter-model-metadata";
export type {
  CombinedToolsAndSchemaProvider,
  MidConversationChannelsDeclaration,
} from "./adapter-model-metadata";

export {
  MODEL_REASONING_CAPABILITIES,
  REASONING_REPLAY_FORMATS,
} from "./reasoning-capabilities";
export type { AnthropicThinkingSupport } from "./anthropic-thinking";
export type {
  ModelReasoningCapabilities,
  ReasoningProvenance,
  ReasoningReplayFormat,
} from "./reasoning-capabilities";

const MODEL_REASONING_CAPABILITIES_BY_ID: Readonly<
  Record<string, ModelReasoningCapabilities>
> = MODEL_REASONING_CAPABILITIES;

export const getModelReasoningCapabilities = (modelId: string) => {
  const normalized = normalizeModelCatalogId(modelId);
  return Object.hasOwn(MODEL_REASONING_CAPABILITIES_BY_ID, normalized)
    ? (MODEL_REASONING_CAPABILITIES_BY_ID[normalized] ?? null)
    : null;
};
