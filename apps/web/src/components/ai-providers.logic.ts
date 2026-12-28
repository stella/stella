import { panic } from "better-result";

import type {
  OrganizationAIProvider,
  TanStackAIProvider,
} from "@stll/ai-catalog";
import { ORGANIZATION_AI_PROVIDER_BRANDS } from "@stll/api-contract/organization-ai-provider-brands";

import { keysOf } from "@/lib/arrays";

// The first load names providers in its notices, so this module takes only
// types from the model catalog.

const PROVIDER_BRANDS = ORGANIZATION_AI_PROVIDER_BRANDS satisfies Record<
  Exclude<OrganizationAIProvider, "openai_compatible">,
  string
>;

const CATALOG_PROVIDER_LABELS = {
  google: PROVIDER_BRANDS.google,
  anthropic: PROVIDER_BRANDS.anthropic,
  openai: PROVIDER_BRANDS.openai,
  openrouter: PROVIDER_BRANDS.openrouter,
  mistral: PROVIDER_BRANDS.mistral,
  bedrock: PROVIDER_BRANDS.bedrock,
} as const satisfies Record<TanStackAIProvider, string>;

export const PROVIDER_KEYS = keysOf(CATALOG_PROVIDER_LABELS);

/**
 * How a provider is named: by its brand, which no locale translates, or by a
 * message for a provider named by what it is.
 */
type ProviderLabel =
  { kind: "brand"; name: string } | { kind: "message"; key: ProviderLabelKey };

/** The `organization.aiConfig` messages that name a provider. */
type ProviderLabelKey = "openAICompatible.provider";

/** Translates a provider's name from the `organization.aiConfig` messages. */
export type ProviderLabelTranslate = (key: ProviderLabelKey) => string;

const PROVIDER_LABELS = {
  google: { kind: "brand", name: CATALOG_PROVIDER_LABELS.google },
  anthropic: { kind: "brand", name: CATALOG_PROVIDER_LABELS.anthropic },
  openai: { kind: "brand", name: CATALOG_PROVIDER_LABELS.openai },
  openrouter: { kind: "brand", name: CATALOG_PROVIDER_LABELS.openrouter },
  mistral: { kind: "brand", name: CATALOG_PROVIDER_LABELS.mistral },
  bedrock: { kind: "brand", name: CATALOG_PROVIDER_LABELS.bedrock },
  azure_foundry: { kind: "brand", name: PROVIDER_BRANDS.azure_foundry },
  openai_compatible: { kind: "message", key: "openAICompatible.provider" },
} as const satisfies Record<OrganizationAIProvider, ProviderLabel>;

/**
 * Every provider an organization can add. Azure AI Foundry and an
 * OpenAI-compatible server run the organization's own models, so they have no
 * catalog models: their model ids are the deployments or models listed on
 * their row.
 */
export const ORGANIZATION_PROVIDER_KEYS = keysOf(PROVIDER_LABELS);

export type ProviderValue = (typeof ORGANIZATION_PROVIDER_KEYS)[number];
export type CatalogProviderValue = (typeof PROVIDER_KEYS)[number];

/**
 * The providers one row can hold: a pasted key, or an OpenAI-compatible
 * server with its base URL and models beside it. An Azure AI Foundry row
 * needs its deployment families, which the organization's AI settings page
 * edits; a stored Azure row still shows under its own name.
 */
export const KEY_ROW_PROVIDER_KEYS = [
  ...PROVIDER_KEYS,
  "openai_compatible",
] as const satisfies readonly ProviderValue[];

/** A provider's name in the reader's language. */
export const providerLabel = (
  provider: ProviderValue,
  translate: ProviderLabelTranslate,
): string => {
  const label: ProviderLabel = PROVIDER_LABELS[provider];
  switch (label.kind) {
    case "brand":
      return label.name;
    case "message":
      return translate(label.key);
    default:
      label satisfies never;
      return panic("Unhandled provider label");
  }
};

export const isProviderValue = (value: string | null): value is ProviderValue =>
  value !== null &&
  ORGANIZATION_PROVIDER_KEYS.some((provider) => provider === value);
