/**
 * The brand of each provider an organization can configure, which no locale
 * translates. An OpenAI-compatible server has none: it is named by what it
 * is, in the reader's language.
 */
export const ORGANIZATION_AI_PROVIDER_BRANDS = {
  google: "Google",
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  mistral: "Mistral",
  bedrock: "Bedrock",
  azure_foundry: "Azure AI Foundry",
} as const;
