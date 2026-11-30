import { Result } from "better-result";

import { parseSafeOutboundUrl } from "@/api/lib/safe-outbound-fetch";

export const AZURE_FOUNDRY_DEFAULT_API_VERSION = "v1";

/**
 * The DNS zones Azure serves OpenAI deployments from. An organization's
 * endpoint must sit under one of them, so a saved endpoint can only reach
 * Microsoft's own front doors, never a host the organization or an attacker
 * controls (the runtime adapter sends with the platform `fetch`, which does
 * not pin DNS the way the safe outbound fetch does).
 */
const AZURE_FOUNDRY_HOST_SUFFIXES = [
  ".openai.azure.com",
  ".cognitiveservices.azure.com",
  ".services.ai.azure.com",
] as const;

export const resolveAzureFoundryApiVersion = (
  apiVersion: string | undefined,
): string => apiVersion?.trim() || AZURE_FOUNDRY_DEFAULT_API_VERSION;

export type AzureFoundryBaseURLResult =
  { ok: true; baseURL: string } | { ok: false; error: string };

/**
 * Normalize an Azure AI Foundry / Azure OpenAI endpoint into the stored
 * base URL shape. User-pasted `/openai/v1` endpoints are stored without the
 * trailing `/v1`; `azureFoundryResponsesBaseURL` adds it back for requests.
 */
export const normalizeAzureFoundryBaseURL = (
  rawEndpoint: string,
): AzureFoundryBaseURLResult => {
  const safeURL = parseSafeOutboundUrl(rawEndpoint.trim());
  if (Result.isError(safeURL)) {
    return {
      ok: false,
      error: safeURL.error.message.replace(/^URL\b/u, "Endpoint"),
    };
  }

  const parsed = safeURL.value;
  if (!isAzureFoundryHost(parsed.hostname)) {
    return {
      ok: false,
      error:
        "Endpoint must be an Azure OpenAI or Azure AI Foundry host " +
        "(*.openai.azure.com, *.cognitiveservices.azure.com or " +
        "*.services.ai.azure.com)",
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      ok: false,
      error: "Endpoint must not include query parameters or fragments",
    };
  }

  const path = normalizeEndpointPath(parsed.pathname);
  if (!path.ok) {
    return path;
  }

  return {
    ok: true,
    baseURL: `${parsed.origin}${path.pathname}`,
  };
};

type EndpointPathResult =
  { ok: true; pathname: string } | { ok: false; error: string };

const normalizeEndpointPath = (rawPathname: string): EndpointPathResult => {
  const pathname = trimTrailingSlashes(rawPathname);

  if (pathname === "") {
    return { ok: true, pathname: "/openai" };
  }

  if (pathname === "/openai") {
    return { ok: true, pathname };
  }

  if (pathname === "/openai/v1") {
    return { ok: true, pathname: "/openai" };
  }

  if (pathname.startsWith("/api/projects/")) {
    if (pathname.endsWith("/openai")) {
      return { ok: true, pathname };
    }
    if (pathname.endsWith("/openai/v1")) {
      return {
        ok: true,
        pathname: pathname.slice(0, -"/v1".length),
      };
    }
    return { ok: true, pathname: `${pathname}/openai` };
  }

  return {
    ok: false,
    error:
      "Endpoint must be an Azure OpenAI /openai/v1 endpoint or an Azure Foundry project endpoint",
  };
};

const isAzureFoundryHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return AZURE_FOUNDRY_HOST_SUFFIXES.some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length,
  );
};

/**
 * The base URL the Responses adapter and the validation probe send to: the
 * stored endpoint normalized again (a config saved before the host rule
 * existed fails here instead of being sent to), plus the `/v1` API path.
 */
export const azureFoundryResponsesBaseURL = (
  storedBaseURL: string,
): AzureFoundryBaseURLResult => {
  const normalized = normalizeAzureFoundryBaseURL(storedBaseURL);
  return normalized.ok
    ? { ok: true, baseURL: `${normalized.baseURL}/v1` }
    : normalized;
};

/**
 * Which deployments an organization may run. A config saved before
 * deployments were validated on save has none recorded: it loads, and the
 * settings page asks the admin to validate it again before it runs.
 */
export type AzureFoundryDeploymentState =
  | { status: "validated"; deployments: readonly string[] }
  | { status: "needs-validation" };

export const azureFoundryDeploymentState = (config: {
  deployments?: readonly string[] | undefined;
}): AzureFoundryDeploymentState =>
  config.deployments === undefined || config.deployments.length === 0
    ? { status: "needs-validation" }
    : { status: "validated", deployments: config.deployments };

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 1 && value[end - 1] === "/") {
    end -= 1;
  }
  if (end === 1 && value === "/") {
    return "";
  }
  return value.slice(0, end);
};
