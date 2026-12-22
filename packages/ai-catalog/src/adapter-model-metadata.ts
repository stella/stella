import type { BYOKModelIdByProvider } from "./index";

/**
 * The per-model data the TanStack AI text adapters read from their own
 * model tables and that stella supplies through the adapters' documented
 * hooks instead (`midConversationChannels`, `supportsCombinedToolsAndSchema`).
 * Reasoning effort, encrypted reasoning, thinking and sampling already reach
 * every request explicitly through `modelOptions`, built from this catalog;
 * the levels `chat({ reasoning })` resolves come from the reviewed efforts
 * (`getAdapterReasoning` in `./index`).
 *
 * Each map is total over the provider's offered models, so offering a model
 * forces a decision here rather than a row patched into an adapter.
 * `apps/api/src/lib/adapter-model-metadata.test.ts` holds every entry to the
 * adapter's own table wherever upstream lists the model.
 */

/** The mid-conversation channels (`MidConversationChannels` in
 *  `@tanstack/ai`) a model takes; `null` for none. */
export type MidConversationChannelsDeclaration = {
  readonly tools: boolean;
  readonly systemPrompts: boolean;
} | null;

const TOOLS_AND_SYSTEM_PROMPTS = {
  tools: true,
  systemPrompts: true,
} as const satisfies MidConversationChannelsDeclaration;

/** OpenAI Responses models: the channels the adapter may send mid-run. */
export const OPENAI_MID_CONVERSATION_CHANNELS = {
  "gpt-6.2-astra": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-6.2-sol": null,
  "gpt-6.3-astra": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-6.1-sol": null,
  "gpt-6.1-terra": null,
  "gpt-6-astra": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-6-sol": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-6-luna": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-5.6": null,
  "gpt-5.6-terra": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-5.6-luna": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-5.5": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-5.4": null,
  "gpt-5.4-mini": TOOLS_AND_SYSTEM_PROMPTS,
  "gpt-5.2": null,
} as const satisfies Record<
  BYOKModelIdByProvider["openai"],
  MidConversationChannelsDeclaration
>;

export const COMBINED_TOOLS_AND_SCHEMA_PROVIDERS = [
  "anthropic",
  "openrouter",
] as const;
export type CombinedToolsAndSchemaProvider =
  (typeof COMBINED_TOOLS_AND_SCHEMA_PROVIDERS)[number];

/**
 * Whether a model answers tools and a JSON Schema output in one streaming
 * request, so a structured run needs no separate final request.
 */
export const COMBINED_TOOLS_AND_SCHEMA = {
  anthropic: {
    "claude-sonnet-5-6": true,
    "claude-sonnet-5-5": true,
    "claude-sonnet-5": true,
    "claude-fable-5-2": true,
    "claude-fable-5-1": true,
    "claude-fable-5": true,
    "claude-opus-5-6": true,
    "claude-opus-5-5": true,
    "claude-opus-5": true,
    "claude-opus-4-8": true,
    "claude-opus-4-7": true,
    "claude-sonnet-4-6": true,
    "claude-opus-4-6": true,
    "claude-haiku-5-5": true,
    "claude-haiku-4-5-20251001": true,
  },
  openrouter: {
    "openai/gpt-6.2-astra": true,
    "openai/gpt-6.2-sol": true,
    "openai/gpt-6.3-astra": true,
    "openai/gpt-6.1-sol": true,
    "openai/gpt-6.1-terra": true,
    "openai/gpt-6-astra": true,
    "openai/gpt-6-sol": true,
    "openai/gpt-6-luna": true,
    "openai/gpt-5.6-sol": true,
    "openai/gpt-5.6-terra": true,
    "openai/gpt-5.6-luna": true,
    "google/gemini-helium": true,
    "google/gemini-4-neon": true,
    "google/gemini-4-hydrogen": true,
    "google/gemini-4-carbon": true,
    "google/gemini-3.8-flash": true,
    "google/gemini-3.6-flash": true,
    "google/gemini-3.5-flash-lite": true,
    "google/gemini-3.1-pro-preview": true,
    "anthropic/claude-haiku-5.5": true,
    "anthropic/claude-opus-5.6": true,
    "anthropic/claude-sonnet-5.6": true,
    "anthropic/claude-sonnet-5.5": true,
    "anthropic/claude-sonnet-5": true,
    "anthropic/claude-opus-5": true,
    "anthropic/claude-opus-4.8": true,
    "anthropic/claude-sonnet-4.6": true,
    "openai/gpt-5.5": true,
    "openai/gpt-5.4-mini": true,
    "mistralai/mistral-5-flash": true,
    "mistralai/mistral-5-nano": true,
  },
} as const satisfies {
  [TProvider in CombinedToolsAndSchemaProvider]: Record<
    BYOKModelIdByProvider[TProvider],
    boolean
  >;
};

/**
 * OpenRouter models that take JSON mode (`json_object`) and no JSON Schema
 * output. Such a model never combines tools and a schema, and a request
 * that routes to one runs in JSON mode.
 */
export const OPENROUTER_JSON_OBJECT_ONLY = {
  "openai/gpt-6.2-astra": false,
  "openai/gpt-6.2-sol": false,
  "openai/gpt-6.3-astra": false,
  "openai/gpt-6.1-sol": false,
  "openai/gpt-6.1-terra": false,
  "openai/gpt-6-astra": false,
  "openai/gpt-6-sol": false,
  "openai/gpt-6-luna": false,
  "openai/gpt-5.6-sol": false,
  "openai/gpt-5.6-terra": false,
  "openai/gpt-5.6-luna": false,
  "google/gemini-helium": false,
  "google/gemini-4-neon": false,
  "google/gemini-4-hydrogen": false,
  "google/gemini-4-carbon": false,
  "google/gemini-3.8-flash": false,
  "google/gemini-3.6-flash": false,
  "google/gemini-3.5-flash-lite": false,
  "google/gemini-3.1-pro-preview": false,
  "anthropic/claude-haiku-5.5": false,
  "anthropic/claude-opus-5.6": false,
  "anthropic/claude-sonnet-5.6": false,
  "anthropic/claude-sonnet-5.5": false,
  "anthropic/claude-sonnet-5": false,
  "anthropic/claude-opus-5": false,
  "anthropic/claude-opus-4.8": false,
  "anthropic/claude-sonnet-4.6": false,
  "openai/gpt-5.5": false,
  "openai/gpt-5.4-mini": false,
  "mistralai/mistral-5-flash": false,
  "mistralai/mistral-5-nano": false,
} as const satisfies Record<BYOKModelIdByProvider["openrouter"], boolean>;

const OPENAI_MID_CONVERSATION_CHANNELS_BY_ID: Readonly<
  Record<string, MidConversationChannelsDeclaration>
> = OPENAI_MID_CONVERSATION_CHANNELS;

/**
 * The declared channels of an offered OpenAI model (`null` for none), or
 * `undefined` for an id the catalog does not offer (a deployment override, a
 * dev model), which keeps the adapter's own answer. The id is matched as the
 * adapter matches it, exactly.
 */
export const getOpenAIMidConversationChannels = (
  modelId: string,
): MidConversationChannelsDeclaration | undefined =>
  Object.hasOwn(OPENAI_MID_CONVERSATION_CHANNELS_BY_ID, modelId)
    ? OPENAI_MID_CONVERSATION_CHANNELS_BY_ID[modelId]
    : undefined;

const COMBINED_TOOLS_AND_SCHEMA_BY_ID: Readonly<
  Record<CombinedToolsAndSchemaProvider, Readonly<Record<string, boolean>>>
> = COMBINED_TOOLS_AND_SCHEMA;

/**
 * Whether an offered model combines tools and a JSON Schema output, or
 * `undefined` for an id the catalog does not offer, which keeps the
 * adapter's own answer. The id is matched as the adapter matches it, exactly.
 */
export const getCombinedToolsAndSchema = ({
  provider,
  modelId,
}: {
  provider: CombinedToolsAndSchemaProvider;
  modelId: string;
}): boolean | undefined => {
  const declared = COMBINED_TOOLS_AND_SCHEMA_BY_ID[provider];
  return Object.hasOwn(declared, modelId) ? declared[modelId] : undefined;
};

const OPENROUTER_JSON_OBJECT_ONLY_BY_ID: Readonly<Record<string, boolean>> =
  OPENROUTER_JSON_OBJECT_ONLY;

/**
 * Whether an offered OpenRouter model takes JSON mode only, or `undefined`
 * for an id the catalog does not offer, which keeps the adapter's own
 * answer. The id is matched exactly.
 */
export const getOpenRouterJsonObjectOnly = (
  modelId: string,
): boolean | undefined =>
  Object.hasOwn(OPENROUTER_JSON_OBJECT_ONLY_BY_ID, modelId)
    ? OPENROUTER_JSON_OBJECT_ONLY_BY_ID[modelId]
    : undefined;
