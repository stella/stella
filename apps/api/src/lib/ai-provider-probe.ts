import { Result } from "better-result";

import { PROVIDER_SETUP_ERROR_CODE } from "@stll/api-contract/provider-setup";
/**
 * Lightweight provider key health-check. Calls the provider's
 * own auth/list-models endpoint (no token cost). Used pre-save
 * in BYOK flows so the user gets a green/red signal before
 * committing the config.
 */
import type { ProviderSetupErrorCode } from "@stll/api-contract/provider-setup";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  AZURE_FOUNDRY_API_VERSION,
  azureFoundryResponsesBaseURL,
} from "@/api/lib/azure-foundry";
import { anthropicWorkspaceHeaders } from "@/api/lib/chat/anthropic-config";
import { PROVIDER_DATA_POLICY } from "@/api/lib/chat/provider-data-policy";
import { identifyProviderSetupError } from "@/api/lib/errors/provider-error-catalogue";
import { PROVIDER_ERROR_TEXT_MAX_BYTES } from "@/api/lib/errors/redacted-provider-diagnostic";
import { normalizeHuggingFaceBaseURL } from "@/api/lib/huggingface";
import { sanitizeCredentialText } from "@/api/lib/observability/credential-text";
import type {
  SafeOutboundFetchBody,
  SafeOutboundFetchResponse,
  SafeOutboundHeaders,
} from "@/api/lib/safe-outbound-fetch";

const DEFAULT_VALIDATION_TIMEOUT_MS = 5000;
const PROBE_MAX_BYTES = 1_000_000;
type ProbeFetch = (opts: {
  body?: SafeOutboundFetchBody;
  headers?: SafeOutboundHeaders;
  maxBytes: number;
  method?: string;
  permit: ThirdPartyOutboundPermit;
  timeoutMs: number;
  url: string | URL;
}) => ReturnType<typeof safeOutboundFetchBytes>;

const PROVIDER_PROBE_VALUES = [
  "google",
  "openrouter",
  "openai",
  "azure_foundry",
  "anthropic",
  "bedrock",
  "mistral",
  "huggingface",
] as const;

type ProviderProbeValue = (typeof PROVIDER_PROBE_VALUES)[number];

type ProviderProbeFailure = {
  valid: false;
  error: string;
  code?: ProviderSetupErrorCode;
};

export type ProviderProbeResult = { valid: true } | ProviderProbeFailure;

type ProbeTarget = {
  url: URL;
  headers?: Record<string, string>;
};

const PROBE_TARGETS: Record<
  Exclude<ProviderProbeValue, "azure_foundry" | "huggingface">,
  (apiKey: string) => ProbeTarget
> = {
  google: (apiKey) => ({
    url: new URL("https://generativelanguage.googleapis.com/v1beta/models"),
    headers: { "x-goog-api-key": apiKey },
  }),
  anthropic: (apiKey) => ({
    url: new URL("https://api.anthropic.com/v1/models"),
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
  }),
  bedrock: (apiKey) => ({
    url: new URL("https://bedrock.us-east-1.amazonaws.com/foundation-models"),
    headers: { Authorization: `Bearer ${apiKey}` },
  }),
  openai: (apiKey) => ({
    url: new URL("https://api.openai.com/v1/models"),
    headers: { Authorization: `Bearer ${apiKey}` },
  }),
  openrouter: (apiKey) => ({
    url: new URL(
      `${PROVIDER_DATA_POLICY.public_corpus.serverURLs.eu}/auth/key`,
    ),
    headers: { Authorization: `Bearer ${apiKey}` },
  }),
  mistral: (apiKey) => ({
    url: new URL("https://api.mistral.ai/v1/models"),
    headers: { Authorization: `Bearer ${apiKey}` },
  }),
};

const PROVIDER_LABELS: Record<ProviderProbeValue, string> = {
  google: "Google",
  anthropic: "Anthropic",
  bedrock: "Bedrock",
  openai: "OpenAI",
  azure_foundry: "Azure AI Foundry",
  openrouter: "OpenRouter",
  mistral: "Mistral",
  huggingface: "Hugging Face",
};

/** What a failed probe may have rejected, in the words the admin entered. */
const PROVIDER_REJECTED_SETTING = {
  google: "key",
  anthropic: "key",
  bedrock: "key",
  openai: "key",
  azure_foundry: "key, endpoint or deployment",
  openrouter: "key",
  mistral: "key",
  huggingface: "key or endpoint",
} as const satisfies Record<ProviderProbeValue, string>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const parseJsonBody = (
  response: SafeOutboundFetchResponse,
): Record<string, unknown> | undefined => {
  const result = Result.try((): unknown =>
    JSON.parse(new TextDecoder().decode(response.body)),
  );
  return result.isOk() && isRecord(result.value) ? result.value : undefined;
};

const extractDetail = (
  response: SafeOutboundFetchResponse,
  apiKey: string,
): string | undefined => {
  const body = parseJsonBody(response);
  if (!body) {
    return undefined;
  }
  const errorField = body["error"];
  if (typeof errorField === "string") {
    return sanitizeCredentialText(errorField, [apiKey]).text;
  }
  if (isRecord(errorField) && typeof errorField["message"] === "string") {
    return sanitizeCredentialText(errorField["message"], [apiKey]).text;
  }
  if (typeof body["message"] === "string") {
    return sanitizeCredentialText(body["message"], [apiKey]).text;
  }
  return undefined;
};

type ProviderProbeFailureOptions = {
  apiKey: string;
  provider: ProviderProbeValue;
  response: SafeOutboundFetchResponse;
};

const providerProbeFailure = ({
  apiKey,
  provider,
  response,
}: ProviderProbeFailureOptions): ProviderProbeFailure => {
  const label = PROVIDER_LABELS[provider];
  const detail = extractDetail(response, apiKey);
  if (
    detail !== undefined &&
    new TextEncoder().encode(detail).byteLength > PROVIDER_ERROR_TEXT_MAX_BYTES
  ) {
    return {
      valid: false,
      error: `${label} returned an error message exceeding the 64 KiB diagnostic limit (HTTP ${response.status}); verification could not display the full provider error`,
    };
  }

  const parsed = parseJsonBody(response);
  const error = isRecord(parsed?.["error"]) ? parsed["error"] : parsed;
  const code = identifyProviderSetupError({ provider, error });
  const rejected = PROVIDER_REJECTED_SETTING[provider];
  const summary = `${label} rejected the ${rejected} (HTTP ${response.status})`;
  return {
    valid: false,
    ...(code === undefined ? {} : { code }),
    error: detail ? `${summary}: ${detail}` : summary,
  };
};

/**
 * Where a provider without a fixed endpoint is served, which Azure
 * deployments it must expose, and how the probe reaches it.
 */
export type ProbeProviderOptions = {
  apiKey: string;
  permit: ThirdPartyOutboundPermit;
  provider: ProviderProbeValue;
  anthropicWorkspaceId?: string | undefined;
  endpoint?: string | undefined;
  /** The Azure AI Foundry deployments to call, each once. */
  azureDeployments?: readonly string[] | undefined;
  timeoutMs?: number;
  fetchBytes?: ProbeFetch;
};

export const probeProvider = async ({
  apiKey,
  provider,
  permit,
  endpoint,
  anthropicWorkspaceId,
  azureDeployments,
  timeoutMs = DEFAULT_VALIDATION_TIMEOUT_MS,
  fetchBytes = safeOutboundFetchBytes,
}: ProbeProviderOptions): Promise<ProviderProbeResult> => {
  if (provider === "anthropic" && apiKey.startsWith("sk-ant-oat")) {
    return {
      valid: false,
      code: PROVIDER_SETUP_ERROR_CODE.anthropicSubscriptionToken,
      error:
        "Anthropic: OAuth subscription tokens cannot authenticate API requests.",
    };
  }
  if (provider === "azure_foundry") {
    return await probeAzureFoundry({
      apiKey,
      endpoint,
      deployments: azureDeployments,
      timeoutMs,
      fetchBytes,
      permit,
    });
  }

  if (provider === "huggingface") {
    return await probeHuggingFace({
      apiKey,
      endpoint,
      fetchBytes,
      permit,
      timeoutMs,
    });
  }

  const target = PROBE_TARGETS[provider](apiKey);
  if (provider === "anthropic") {
    target.headers = {
      ...target.headers,
      ...anthropicWorkspaceHeaders(anthropicWorkspaceId),
    };
  }
  const response = await fetchBytes({
    permit,
    url: target.url,
    ...(target.headers === undefined ? {} : { headers: target.headers }),
    maxBytes: PROBE_MAX_BYTES,
    method: "GET",
    timeoutMs,
  });

  if (Result.isError(response)) {
    throw response.error;
  }

  if (response.value.ok) {
    return { valid: true };
  }

  return providerProbeFailure({ apiKey, provider, response: response.value });
};

const probeHuggingFace = async ({
  apiKey,
  endpoint,
  fetchBytes,
  permit,
  timeoutMs,
}: {
  apiKey: string;
  endpoint: string | undefined;
  fetchBytes: ProbeFetch;
  permit: ThirdPartyOutboundPermit;
  timeoutMs: number;
}): Promise<ProviderProbeResult> => {
  const trimmed = endpoint?.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: "Hugging Face endpoint is required",
    };
  }

  const normalized = normalizeHuggingFaceBaseURL(trimmed);
  if (!normalized.ok) {
    return { valid: false, error: normalized.error };
  }
  const url = new URL(`${normalized.baseURL}/models`);

  const response = await fetchBytes({
    permit,
    url,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: PROBE_MAX_BYTES,
    method: "GET",
    timeoutMs,
  });

  if (Result.isError(response)) {
    throw response.error;
  }

  if (response.value.ok) {
    return { valid: true };
  }

  return providerProbeFailure({
    apiKey,
    provider: "huggingface",
    response: response.value,
  });
};

const AZURE_FOUNDRY_RATE_LIMITED_STATUS = 429;

/**
 * The smallest Responses request a deployment answers: a short input, the
 * API's minimum output allowance, and nothing stored on the resource.
 */
const azureFoundryProbeBody = (deployment: string): string =>
  JSON.stringify({
    model: deployment,
    input: "Reply with OK.",
    max_output_tokens: 16,
    store: false,
  });

/**
 * Validate an Azure AI Foundry config with one real Responses call per
 * deployment, the request every chat and agent turn makes: a key, endpoint
 * or deployment the runtime could not use fails here, at save time.
 */
const probeAzureFoundry = async ({
  apiKey,
  endpoint,
  deployments,
  timeoutMs,
  fetchBytes,
  permit,
}: {
  apiKey: string;
  endpoint: string | undefined;
  deployments: readonly string[] | undefined;
  timeoutMs: number;
  fetchBytes: ProbeFetch;
  permit: ThirdPartyOutboundPermit;
}): Promise<ProviderProbeResult> => {
  if (!endpoint?.trim()) {
    return {
      valid: false,
      error: "Azure AI Foundry endpoint is required",
    };
  }
  if (deployments === undefined || deployments.length === 0) {
    return {
      valid: false,
      error: "Add at least one Azure AI Foundry deployment",
    };
  }

  const base = azureFoundryResponsesBaseURL(endpoint);
  if (!base.ok) {
    return { valid: false, error: base.error };
  }

  const results = await Promise.all(
    deployments.map(async (deployment) => {
      const url = new URL(`${base.baseURL}/responses`);
      // The same query the runtime adapter sends, so a pass here is a pass
      // there.
      url.searchParams.set("api-version", AZURE_FOUNDRY_API_VERSION);
      const response = await fetchBytes({
        permit,
        url,
        body: azureFoundryProbeBody(deployment),
        headers: { "api-key": apiKey, "content-type": "application/json" },
        maxBytes: PROBE_MAX_BYTES,
        method: "POST",
        timeoutMs,
      });
      if (Result.isError(response)) {
        throw response.error;
      }
      // Azure answers 429 only after it accepted the key and found the
      // deployment, so a deployment at its rate limit is a usable one: the
      // save goes through rather than calling a busy quota a rejected setting.
      if (
        response.value.ok ||
        response.value.status === AZURE_FOUNDRY_RATE_LIMITED_STATUS
      ) {
        return { valid: true } as const;
      }
      const failure = providerProbeFailure({
        apiKey,
        provider: "azure_foundry",
        response: response.value,
      });
      return {
        ...failure,
        error: `Deployment "${deployment}": ${failure.error}`,
      };
    }),
  );

  const failures = results.flatMap((result) => (result.valid ? [] : [result]));
  const firstFailure = failures.at(0);
  if (firstFailure === undefined) {
    return { valid: true };
  }
  const sharedCode = failures.every(({ code }) => code === firstFailure.code)
    ? firstFailure.code
    : undefined;
  return {
    valid: false,
    ...(sharedCode === undefined ? {} : { code: sharedCode }),
    error: failures.map(({ error }) => error).join("; "),
  };
};
