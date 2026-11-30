import { Result } from "better-result";

import { parseSafeOutboundUrl } from "@/api/lib/safe-outbound-fetch";

/**
 * The API version every request sends. The TanStack Azure adapter always
 * appends `api-version` (its client refuses an empty one), and Azure's `/v1`
 * surface accepts only `v1` there: a dated version is refused ("API version
 * not supported"). A version stored by an older config is therefore ignored.
 */
export const AZURE_FOUNDRY_API_VERSION = "v1";

/**
 * The DNS zones Azure serves OpenAI deployments from. An organization's
 * endpoint must sit under one of them, so a saved endpoint can only reach
 * Microsoft's own front doors, never a host the organization or an attacker
 * controls (the runtime adapter sends with the platform `fetch`, which does
 * not pin DNS the way the safe outbound fetch does). Sovereign clouds
 * (`azure.us`, `azure.cn`) are not included.
 */
const AZURE_FOUNDRY_HOST_SUFFIXES = [
  ".openai.azure.com",
  ".cognitiveservices.azure.com",
  ".services.ai.azure.com",
] as const;

/** Foundry project endpoints are served from the resource's own host. */
const AZURE_FOUNDRY_PROJECT_HOST_SUFFIX = ".services.ai.azure.com";

export type AzureFoundryBaseURLResult =
  { ok: true; baseURL: string } | { ok: false; error: string };

/**
 * Normalize an Azure OpenAI or Azure AI Foundry endpoint to the stored shape,
 * `https://<resource host>/openai`. Every accepted form names one resource:
 * the resource root, its `/openai` or `/openai/v1` path, or a Foundry project
 * endpoint (`/api/projects/<project>`, optionally with `/openai` or
 * `/openai/v1`). A project endpoint is reduced to its resource, because
 * deployments belong to the resource, and the project path's own `/v1`
 * surface refuses the `api-version` parameter the adapter always sends.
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
  const host = parsed.hostname.toLowerCase();
  if (!hasSuffix(host, AZURE_FOUNDRY_HOST_SUFFIXES)) {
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
  if (parsed.port !== "") {
    return { ok: false, error: "Endpoint must not include a port" };
  }

  const shape = endpointPathShape(trimTrailingSlashes(parsed.pathname));
  if (
    shape === "unknown" ||
    (shape === "project" &&
      !hasSuffix(host, [AZURE_FOUNDRY_PROJECT_HOST_SUFFIX]))
  ) {
    return {
      ok: false,
      error:
        "Endpoint must be an Azure OpenAI resource endpoint or an Azure " +
        "AI Foundry project endpoint",
    };
  }

  return { ok: true, baseURL: `https://${host}/openai` };
};

const PROJECT_ENDPOINT_PATH =
  /^\/api\/projects\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/openai(?:\/v1)?)?$/u;

const endpointPathShape = (
  pathname: string,
): "resource" | "project" | "unknown" => {
  if (pathname === "" || pathname === "/openai" || pathname === "/openai/v1") {
    return "resource";
  }
  return PROJECT_ENDPOINT_PATH.test(pathname) ? "project" : "unknown";
};

const hasSuffix = (host: string, suffixes: readonly string[]): boolean =>
  suffixes.some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length,
  );

/**
 * The base URL the Responses adapter and the validation probe send to:
 * `https://<resource host>/openai/v1`. The stored endpoint is normalized
 * again, so a config saved before the host rule, or with a project path,
 * resolves to its resource or fails instead of being sent to.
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
 * Whether an organization's Azure AI Foundry config can run, and where. A
 * config saved before deployments were validated has none recorded, and one
 * whose stored endpoint fails the host rule must not be sent to: both load,
 * and the settings page asks the admin to validate them again.
 */
export type AzureFoundryConfigState =
  | {
      status: "validated";
      deployments: readonly string[];
      responsesBaseURL: string;
    }
  | {
      status: "needs-validation";
      reason: "deployments-missing" | "endpoint-invalid";
    };

export const azureFoundryConfigState = (config: {
  baseURL: string;
  deployments?: readonly string[] | undefined;
}): AzureFoundryConfigState => {
  const base = azureFoundryResponsesBaseURL(config.baseURL);
  if (!base.ok) {
    return { status: "needs-validation", reason: "endpoint-invalid" };
  }
  if (config.deployments === undefined || config.deployments.length === 0) {
    return { status: "needs-validation", reason: "deployments-missing" };
  }
  return {
    status: "validated",
    deployments: config.deployments,
    responsesBaseURL: base.baseURL,
  };
};

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
};
