import { panic } from "better-result";

import type { AIProvider } from "@stll/ai-catalog";
import { PROVIDER_SETUP_ERROR_CODE } from "@stll/api-contract/provider-setup";
import type { ProviderSetupErrorCode } from "@stll/api-contract/provider-setup";

import { isRecord } from "@/api/lib/type-guards";

type ProviderSetupErrorOptions = {
  provider: AIProvider;
  error: Record<string, unknown> | undefined;
};

const ACCOUNT_OUT_OF_CREDIT_CODES: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
]);

/**
 * The budgets and key limit that OpenRouter names in the body when one is
 * spent. It answers 403, which it also uses for refusals that are not about
 * money.
 * https://openrouter.ai/docs/api_reference/limits#handling-403-budget-errors
 */
const OPENROUTER_SPENT_LIMIT_SOURCES: ReadonlySet<unknown> = new Set([
  "openrouter_guardrail_budget",
  "openrouter_workspace_budget",
  "openrouter_key_limit",
]);

const isOpenRouterLimitSpent = ({
  metadata,
}: Record<string, unknown>): boolean =>
  isRecord(metadata) &&
  OPENROUTER_SPENT_LIMIT_SOURCES.has(metadata["limit_source"]);

/**
 * A provider error body naming the account as out of credit, or a spending
 * limit on it as spent: by its code, by its type when it carries no code, or
 * by the limit OpenRouter names.
 */
export const isProviderAccountOutOfCredit = (
  body: Record<string, unknown>,
): boolean => {
  if (isOpenRouterLimitSpent(body)) {
    return true;
  }
  const code = body["code"];
  return code === undefined || code === null
    ? body["type"] === "insufficient_quota"
    : typeof code === "string" && ACCOUNT_OUT_OF_CREDIT_CODES.has(code);
};

/**
 * A provider error body naming the configured model as what the key may not
 * use: by its code, or by its type where the code is only a number (Mistral, a
 * model outside the key's subscription tier).
 */
export const isProviderModelUnavailable = (
  body: Record<string, unknown>,
): boolean =>
  body["code"] === "model_not_found" || body["type"] === "tier_not_allowed";

type GoogleSetupErrorReason = "api-not-enabled" | "key-restricted";

const classifyGoogleSetupErrorReason = (
  reason: unknown,
): GoogleSetupErrorReason | undefined => {
  if (reason === "SERVICE_DISABLED") {
    return "api-not-enabled";
  }
  if (
    reason === "API_KEY_HTTP_REFERRER_BLOCKED" ||
    reason === "API_KEY_IP_ADDRESS_BLOCKED" ||
    reason === "API_KEY_SERVICE_BLOCKED"
  ) {
    return "key-restricted";
  }
  return undefined;
};

/**
 * Azure answers a deployment its family's API cannot use in these ways: 404
 * `DeploymentNotFound` for a name the resource does not have (on both the
 * Responses and the Messages API), 400 for a deployment whose model the
 * Responses API does not serve (a Foundry model outside Microsoft's Responses
 * list), and "model not found" or "invalid model" on the Messages API. All
 * are fixed in the Azure portal by deploying a supported model under the
 * listed name.
 */
const AZURE_UNSUPPORTED_MODEL_CODES: ReadonlySet<string> = new Set([
  "OperationNotSupported",
  "unsupported_model",
  "model_not_supported",
]);

const isAzureDeploymentUnusable = (error: Record<string, unknown>): boolean => {
  const code = error["code"];
  if (code === "DeploymentNotFound") {
    return true;
  }
  if (typeof code === "string" && AZURE_UNSUPPORTED_MODEL_CODES.has(code)) {
    return true;
  }
  const message =
    typeof error["message"] === "string" ? error["message"].toLowerCase() : "";
  return (
    message.includes("does not work with the specified model") ||
    (message.includes("responses") && message.includes("not supported")) ||
    message.includes("model not found") ||
    message.includes("invalid model")
  );
};

const identifyAnthropicSetupError = (
  error: Record<string, unknown>,
): ProviderSetupErrorCode | undefined => {
  const code = error["code"];
  const type = error["type"];
  const message = typeof error["message"] === "string" ? error["message"] : "";
  if (code === "workspace_required" || code === "missing_workspace_id") {
    return PROVIDER_SETUP_ERROR_CODE.anthropicWorkspaceRequired;
  }
  if (type === "billing_error") {
    return PROVIDER_SETUP_ERROR_CODE.anthropicNoCredits;
  }
  if (type === "permission_error") {
    return PROVIDER_SETUP_ERROR_CODE.anthropicOrganizationRestricted;
  }
  // These generic Anthropic types have no setup-specific code.
  if (code !== undefined && code !== null) {
    return undefined;
  }
  if (type === "authentication_error") {
    if (message.includes("OAuth authentication is currently not supported")) {
      return PROVIDER_SETUP_ERROR_CODE.anthropicSubscriptionToken;
    }
    if (
      message.includes("deactivated") ||
      message.includes("disabled") ||
      message.includes("revoked") ||
      message.includes("expired")
    ) {
      return PROVIDER_SETUP_ERROR_CODE.anthropicKeyDisabled;
    }
  }
  if (type !== "invalid_request_error") {
    return undefined;
  }
  if (
    message.includes("anthropic-workspace-id") &&
    (message.includes("not scoped to a workspace") ||
      message.includes(
        "is required when authenticating with an identity-linked API key",
      ))
  ) {
    return PROVIDER_SETUP_ERROR_CODE.anthropicWorkspaceRequired;
  }
  if (message.includes("must have data retention enabled")) {
    return PROVIDER_SETUP_ERROR_CODE.anthropicRetentionRequired;
  }
  if (
    message.toLowerCase().includes("credit balance") &&
    message.toLowerCase().includes("too low")
  ) {
    return PROVIDER_SETUP_ERROR_CODE.anthropicNoCredits;
  }
  return undefined;
};

export const identifyProviderSetupError = ({
  provider,
  error,
}: ProviderSetupErrorOptions): ProviderSetupErrorCode | undefined => {
  if (error === undefined) {
    return undefined;
  }
  const code = error["code"];
  switch (provider) {
    case "anthropic":
      return identifyAnthropicSetupError(error);
    case "openai":
      if (code === "mismatched_organization" || code === "invalid_project") {
        return PROVIDER_SETUP_ERROR_CODE.openaiProjectOrganizationMismatch;
      }
      if (isProviderAccountOutOfCredit(error)) {
        return PROVIDER_SETUP_ERROR_CODE.openaiInsufficientQuota;
      }
      return undefined;
    case "google": {
      const details = error["details"];
      if (!Array.isArray(details)) {
        return undefined;
      }
      for (const detail of details) {
        if (
          !isRecord(detail) ||
          detail["@type"] !== "type.googleapis.com/google.rpc.ErrorInfo"
        ) {
          continue;
        }
        const reason = classifyGoogleSetupErrorReason(detail["reason"]);
        if (reason === undefined) {
          continue;
        }
        switch (reason) {
          case "api-not-enabled":
            return PROVIDER_SETUP_ERROR_CODE.googleApiNotEnabled;
          case "key-restricted":
            return PROVIDER_SETUP_ERROR_CODE.googleKeyRestricted;
          default:
            reason satisfies never;
            return panic("Unhandled Google setup error reason");
        }
      }
      return undefined;
    }
    case "openrouter":
      return code === 402 || isOpenRouterLimitSpent(error)
        ? PROVIDER_SETUP_ERROR_CODE.openrouterNoCredits
        : undefined;
    case "azure_foundry":
      return isAzureDeploymentUnusable(error)
        ? PROVIDER_SETUP_ERROR_CODE.azureModelNotEnabled
        : undefined;
    case "bedrock":
      return code === "AccessDeniedException" ||
        error["name"] === "AccessDeniedException" ||
        error["__type"] === "AccessDeniedException"
        ? PROVIDER_SETUP_ERROR_CODE.bedrockModelNotEnabled
        : undefined;
    case "huggingface":
    case "mistral":
    case "openai_compatible":
      return undefined;
    default:
      provider satisfies never;
      return panic("Unhandled AI provider");
  }
};
