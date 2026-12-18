import { panic, Result } from "better-result";

import { AZURE_FOUNDRY_MODEL_FAMILIES } from "@stll/ai-catalog/deployment-capabilities";
import type { AzureFoundryModelFamily } from "@stll/ai-catalog/deployment-capabilities";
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
import { azureFoundryResource } from "@/api/lib/azure-foundry";
import type {
  AzureFoundryDeployment,
  AzureFoundryResource,
} from "@/api/lib/azure-foundry";
import { anthropicWorkspaceHeaders } from "@/api/lib/chat/anthropic-config";
import { PROVIDER_DATA_POLICY } from "@/api/lib/chat/provider-data-policy";
import { identifyProviderSetupError } from "@/api/lib/errors/provider-error-catalogue";
import { PROVIDER_ERROR_TEXT_MAX_BYTES } from "@/api/lib/errors/redacted-provider-diagnostic";
import { isRetryLaterStatus } from "@/api/lib/errors/upstream-status";
import { normalizeHuggingFaceBaseURL } from "@/api/lib/huggingface";
import { sanitizeCredentialText } from "@/api/lib/observability/credential-text";
import { logger } from "@/api/lib/observability/logger";
import {
  isOutboundTransportFailure,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";
import type {
  BoundedMetadataTransferPolicy,
  SafeOutboundFetchBody,
  SafeOutboundFetchResponse,
  SafeOutboundHeaders,
} from "@/api/lib/safe-outbound-fetch";
import { AZURE_FOUNDRY_FAMILY_RUNTIME } from "@/api/lib/tanstack-ai-models";

const DEFAULT_VALIDATION_TIMEOUT_MS = 5000;
const PROBE_MAX_BYTES = 1_000_000;
type ProbeFetch = (
  opts: {
    body?: SafeOutboundFetchBody;
    headers?: SafeOutboundHeaders;
    method?: string;
    permit: ThirdPartyOutboundPermit;
    url: string | URL;
  } & (
    | { maxBytes: number; timeoutMs: number; transfer?: never }
    | {
        maxBytes?: never;
        timeoutMs?: never;
        transfer: BoundedMetadataTransferPolicy;
      }
  ),
) => ReturnType<typeof safeOutboundFetchBytes>;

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

export const PROVIDER_PROBE_UNAVAILABLE = {
  code: "ai_config_provider_unavailable",
  status: 502,
  message: "Could not verify the AI provider right now. Try again shortly.",
  retryable: true,
} as const;

type ProviderProbeFailure = {
  valid: false;
  error: string;
  code?: ProviderSetupErrorCode | typeof PROVIDER_PROBE_UNAVAILABLE.code;
};

const unavailable = (): ProviderProbeFailure => ({
  valid: false,
  code: PROVIDER_PROBE_UNAVAILABLE.code,
  error: PROVIDER_PROBE_UNAVAILABLE.message,
});

/**
 * A passing probe. An Azure AI Foundry probe also returns each deployment
 * with the model Azure reported serving it, which the save records.
 */
export type ProviderProbeResult =
  | {
      valid: true;
      azureDeployments?: readonly AzureFoundryDeployment[] | undefined;
    }
  | ProviderProbeFailure;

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
  logger.warn("ai_config.provider_probe_response", {
    provider,
    "provider.status_code": response.status,
  });
  const label = PROVIDER_LABELS[provider];
  const parsed = parseJsonBody(response);
  const error = isRecord(parsed?.["error"]) ? parsed["error"] : parsed;
  const code = identifyProviderSetupError({ provider, error });
  // An explicit setup error (e.g. exhausted credit on a 429) is actionable.
  if (code === undefined && isRetryLaterStatus(response.status)) {
    return unavailable();
  }
  const detail = extractDetail(response, apiKey);
  if (
    detail !== undefined &&
    Buffer.byteLength(detail) > PROVIDER_ERROR_TEXT_MAX_BYTES
  ) {
    return {
      valid: false,
      error: `${label} returned an error message exceeding the 64 KiB diagnostic limit (HTTP ${response.status}); verification could not display the full provider error`,
    };
  }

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
  /** The Azure AI Foundry deployments to call, each on its family's API. */
  azureDeployments?: readonly AzureFoundryProbeInput[] | undefined;
  timeoutMs?: number;
  fetchBytes?: ProbeFetch;
};

const probeFetchFailure = (
  provider: ProviderProbeValue,
  cause: unknown,
): ProviderProbeFailure => {
  if (!SafeOutboundFetchError.is(cause)) {
    // The thrown message may include credentials from a provider URL.
    return panic("Unexpected failure in AI provider verification");
  }
  const transport = isOutboundTransportFailure(cause);
  logger.warn("ai_config.provider_probe_failed", {
    provider,
    reason: transport ? "transport" : "policy",
  });
  return transport
    ? unavailable()
    : {
        valid: false,
        error: "The provider endpoint or response failed validation.",
      };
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
    const result = await Result.tryPromise({
      try: async () =>
        await probeAzureFoundry({
          apiKey,
          endpoint,
          deployments: azureDeployments,
          timeoutMs,
          fetchBytes,
          permit,
        }),
      catch: (cause: unknown) => probeFetchFailure(provider, cause),
    });
    return result.isErr() ? result.error : result.value;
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
    return probeFetchFailure(provider, response.error);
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
    return probeFetchFailure("huggingface", response.error);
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

type AzureFoundryProbeInput = Pick<AzureFoundryDeployment, "name" | "family">;

type FamilyCallOptions = {
  apiKey: string;
  deployment: string;
  family: AzureFoundryModelFamily;
  fetchBytes: ProbeFetch;
  permit: ThirdPartyOutboundPermit;
  resource: AzureFoundryResource;
  timeoutMs: number;
};

/** One minimal call on a family's API, through the DNS-pinned fetch. */
const callFamily = async ({
  apiKey,
  deployment,
  family,
  fetchBytes,
  permit,
  resource,
  timeoutMs,
}: FamilyCallOptions): Promise<SafeOutboundFetchResponse> => {
  const runtime = AZURE_FOUNDRY_FAMILY_RUNTIME[family];
  const { url, headers, body } = runtime.probe.request({
    deployment,
    apiKey,
    baseURL: runtime.baseURL(resource),
  });
  // A probe asks for a reply of a few tokens: a total deadline and the
  // metadata cap bound it whole.
  const response = await fetchBytes({
    permit,
    url,
    body,
    headers,
    method: "POST",
    transfer: { type: "bounded-metadata", totalTimeoutMs: timeoutMs },
  });
  if (Result.isError(response)) {
    throw response.error;
  }
  return response.value;
};

/**
 * Azure answers 429 only after it accepted the key and found the deployment,
 * so a deployment at its rate limit is a usable one: the save goes through
 * rather than calling a busy quota a rejected setting.
 */
const answered = (response: SafeOutboundFetchResponse): boolean =>
  response.ok || response.status === AZURE_FOUNDRY_RATE_LIMITED_STATUS;

/**
 * The family a deployment that failed on its chosen family's API answers
 * on instead, if any. Azure does not say a deployment belongs to another
 * family: a Claude endpoint answers an OpenAI deployment with the same 401
 * as a wrong key. Calling the other families tells the two apart, and costs
 * a request only when validation already failed.
 */
const answeringFamily = async (
  options: FamilyCallOptions,
): Promise<AzureFoundryModelFamily | undefined> => {
  const others = AZURE_FOUNDRY_MODEL_FAMILIES.filter(
    (family) => family !== options.family,
  );
  const answers = await Promise.all(
    others.map(async (family) => await callFamily({ ...options, family })),
  );
  return others.find((_family, index) => {
    const response = answers[index];
    return response !== undefined && answered(response);
  });
};

type DeploymentProbeResult =
  { valid: true; deployment: AzureFoundryDeployment } | ProviderProbeFailure;

const probeAzureFoundryDeployment = async ({
  deployment: { name, family },
  ...options
}: Omit<FamilyCallOptions, "deployment" | "family"> & {
  deployment: AzureFoundryProbeInput;
}): Promise<DeploymentProbeResult> => {
  const call = { ...options, deployment: name, family };
  const response = await callFamily(call);
  if (answered(response)) {
    const { probe } = AZURE_FOUNDRY_FAMILY_RUNTIME[family];
    const body = response.ok ? parseJsonBody(response) : undefined;
    const failed = response.ok ? probe.generationFailure(body) : undefined;
    if (failed !== undefined) {
      return {
        valid: false,
        error: `Deployment "${name}": Azure AI Foundry returned no reply: ${failed}`,
      };
    }
    const servedModel = response.ok
      ? probe.servedModel({ headers: response.headers, body })
      : undefined;
    return {
      valid: true,
      deployment: {
        name,
        family,
        ...(servedModel === undefined ? {} : { servedModel }),
      },
    };
  }
  const failure = providerProbeFailure({
    apiKey: options.apiKey,
    provider: "azure_foundry",
    response,
  });
  if (failure.code === PROVIDER_PROBE_UNAVAILABLE.code) {
    return failure;
  }
  const other = await answeringFamily(call);
  if (other !== undefined) {
    const chosen = AZURE_FOUNDRY_FAMILY_RUNTIME[family];
    const actual = AZURE_FOUNDRY_FAMILY_RUNTIME[other];
    return {
      valid: false,
      error:
        `Deployment "${name}" is not ${chosen.modelNoun}: it answers as ` +
        `${actual.modelNoun}. Choose ${actual.label} as its model family.`,
    };
  }
  return { ...failure, error: `Deployment "${name}": ${failure.error}` };
};

/**
 * Validate an Azure AI Foundry config with one real call per deployment on
 * its family's API, the request every chat and agent turn makes: a key,
 * endpoint or deployment the runtime could not use fails here, at save time.
 * A passing deployment comes back with the model Azure reported serving it.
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
  deployments: readonly AzureFoundryProbeInput[] | undefined;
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

  const resource = azureFoundryResource(endpoint);
  if (!resource.ok) {
    return { valid: false, error: resource.error };
  }

  const results = await Promise.all(
    deployments.map(
      async (deployment) =>
        await probeAzureFoundryDeployment({
          apiKey,
          deployment,
          fetchBytes,
          permit,
          resource: resource.resource,
          timeoutMs,
        }),
    ),
  );

  const failures = results.flatMap((result) => (result.valid ? [] : [result]));
  const firstFailure = failures.at(0);
  if (firstFailure === undefined) {
    return {
      valid: true,
      azureDeployments: results.flatMap((result) =>
        result.valid ? [result.deployment] : [],
      ),
    };
  }
  if (failures.some(({ code }) => code === PROVIDER_PROBE_UNAVAILABLE.code)) {
    return unavailable();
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
