import { panic } from "better-result";

import {
  DECISION_MODEL_PROVIDERS,
  ORGANIZATION_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type { OrganizationAIProvider } from "@stll/ai-catalog";

import type {
  DecisionModelProvider,
  OrgAIProviderConfig,
  OrgDecisionModelConfig,
} from "@/api/lib/ai-config";

type StoredKey = { apiKey: string; apiKeyId: string };

const providerEntry = (
  provider: OrganizationAIProvider,
  key: StoredKey,
): OrgAIProviderConfig => {
  switch (provider) {
    case "azure_foundry":
      return {
        provider,
        ...key,
        baseURL: "https://example.openai.azure.com/openai",
        deployments: [{ name: "chat-prod", family: "openai" }],
      };
    case "openai_compatible":
      return {
        provider,
        ...key,
        baseURL: "https://models.example.com/v1",
        models: [
          {
            id: "local-chat",
            toolCalling: "supported",
            replyStart: "answer",
            contextWindowTokens: 32_768,
          },
        ],
      };
    case "anthropic":
    case "bedrock":
    case "google":
    case "mistral":
    case "openai":
    case "openrouter":
      return { provider, ...key, region: "global" };
    default:
      provider satisfies never;
      return panic("Unhandled provider");
  }
};

const decisionEntry = (
  provider: DecisionModelProvider,
  key: StoredKey,
): OrgDecisionModelConfig =>
  provider === "openai"
    ? { provider, ...key, region: "eu", modelId: "gpt-6-luna" }
    : { provider, ...key, modelId: "decision-model" };

/** Every provider an organization can choose, each with its own stored key. */
export const storedProviders = (
  keyOf: (provider: OrganizationAIProvider) => StoredKey,
): OrgAIProviderConfig[] =>
  ORGANIZATION_AI_PROVIDERS.map((provider) =>
    providerEntry(provider, keyOf(provider)),
  );

/** Every decision model provider, with a key of its own. */
export const storedDecisions = (key: StoredKey): OrgDecisionModelConfig[] =>
  DECISION_MODEL_PROVIDERS.map((provider) => decisionEntry(provider, key));
