import * as v from "valibot";

import {
  PROVIDER_SETUP_ERROR_CODE,
  type ProviderSetupErrorCode,
} from "./provider-setup-codes";

export {
  PROVIDER_SETUP_ERROR_CODE,
  type ProviderSetupErrorCode,
} from "./provider-setup-codes";

export const PROVIDER_SETUP_ERROR_CATALOGUE = {
  [PROVIDER_SETUP_ERROR_CODE.anthropicWorkspaceRequired]: {
    provider: "anthropic",
    field: "anthropicWorkspaceId",
    url: "https://console.anthropic.com/settings/workspaces",
  },
  [PROVIDER_SETUP_ERROR_CODE.anthropicSubscriptionToken]: {
    provider: "anthropic",
    field: "apiKey",
    url: "https://console.anthropic.com/settings/keys",
  },
  [PROVIDER_SETUP_ERROR_CODE.anthropicNoCredits]: {
    provider: "anthropic",
    field: "apiKey",
    url: "https://console.anthropic.com/settings/billing",
  },
  [PROVIDER_SETUP_ERROR_CODE.anthropicKeyDisabled]: {
    provider: "anthropic",
    field: "apiKey",
    url: "https://console.anthropic.com/settings/keys",
  },
  [PROVIDER_SETUP_ERROR_CODE.anthropicOrganizationRestricted]: {
    provider: "anthropic",
    field: "apiKey",
    url: "https://console.anthropic.com/settings/organization",
  },
  [PROVIDER_SETUP_ERROR_CODE.anthropicRetentionRequired]: {
    provider: "anthropic",
    field: "apiKey",
    url: "https://platform.claude.com/data-controls/retention",
  },
  [PROVIDER_SETUP_ERROR_CODE.openaiProjectOrganizationMismatch]: {
    provider: "openai",
    field: "apiKey",
    url: "https://platform.openai.com/settings/organization/projects",
  },
  [PROVIDER_SETUP_ERROR_CODE.openaiInsufficientQuota]: {
    provider: "openai",
    field: "apiKey",
    url: "https://platform.openai.com/settings/organization/billing/overview",
  },
  [PROVIDER_SETUP_ERROR_CODE.googleApiNotEnabled]: {
    provider: "google",
    field: "apiKey",
    url: "https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com",
  },
  [PROVIDER_SETUP_ERROR_CODE.googleKeyRestricted]: {
    provider: "google",
    field: "apiKey",
    url: "https://console.cloud.google.com/apis/credentials",
  },
  [PROVIDER_SETUP_ERROR_CODE.openrouterNoCredits]: {
    provider: "openrouter",
    field: "apiKey",
    url: "https://openrouter.ai/settings/credits",
  },
  [PROVIDER_SETUP_ERROR_CODE.azureModelNotEnabled]: {
    provider: "azure_foundry",
    field: "endpoint",
    url: "https://ai.azure.com/",
  },
  [PROVIDER_SETUP_ERROR_CODE.bedrockModelNotEnabled]: {
    provider: "bedrock",
    field: "region",
    url: "https://console.aws.amazon.com/bedrock/home#/modelaccess",
  },
} as const satisfies Record<
  ProviderSetupErrorCode,
  { provider: string; field: string; url: string }
>;

export const providerDiagnosticSchema = v.strictObject({
  provider: v.string(),
  code: v.nullable(v.picklist(Object.values(PROVIDER_SETUP_ERROR_CODE))),
  message: v.string(),
});
export type ProviderDiagnostic = v.InferOutput<typeof providerDiagnosticSchema>;
