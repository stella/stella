export const PROVIDER_SETUP_ERROR_CODE = {
  anthropicWorkspaceRequired: "ai_config_anthropic_workspace_required",
  anthropicSubscriptionToken: "ai_config_anthropic_subscription_token",
  anthropicNoCredits: "ai_config_anthropic_no_credits",
  anthropicKeyDisabled: "ai_config_anthropic_key_disabled",
  anthropicOrganizationRestricted:
    "ai_config_anthropic_organization_restricted",
  anthropicRetentionRequired: "ai_config_anthropic_retention_required",
  openaiProjectOrganizationMismatch:
    "ai_config_openai_project_organization_mismatch",
  openaiInsufficientQuota: "ai_config_openai_insufficient_quota",
  googleApiNotEnabled: "ai_config_google_api_not_enabled",
  googleKeyRestricted: "ai_config_google_key_restricted",
  openrouterNoCredits: "ai_config_openrouter_no_credits",
  azureModelNotEnabled: "ai_config_azure_model_not_enabled",
  bedrockModelNotEnabled: "ai_config_bedrock_model_not_enabled",
} as const;

export type ProviderSetupErrorCode =
  (typeof PROVIDER_SETUP_ERROR_CODE)[keyof typeof PROVIDER_SETUP_ERROR_CODE];
