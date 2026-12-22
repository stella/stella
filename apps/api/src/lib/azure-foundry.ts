import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  AZURE_FOUNDRY_DEPLOYMENT_NAME_PATTERN,
  AZURE_FOUNDRY_MAX_DEPLOYMENTS,
} from "@stll/ai-catalog";
import {
  AZURE_FOUNDRY_MODEL_FAMILIES,
  azureFoundryCatalogModelId,
} from "@stll/ai-catalog/deployment-capabilities";
import type {
  AzureFoundryDeploymentModel,
  AzureFoundryModelFamily,
} from "@stll/ai-catalog/deployment-capabilities";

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
 * The Azure resource an endpoint names. `name` is its custom subdomain, the
 * first label of every host Azure serves it on (`<name>.openai.azure.com`,
 * `<name>.cognitiveservices.azure.com`, `<name>.services.ai.azure.com`).
 */
export type AzureFoundryResource = { host: string; name: string };

/**
 * The resource a stored endpoint names. The stored value is normalized
 * again, so a config saved before the host rule, or with a project path,
 * resolves to its resource or fails instead of being sent to.
 */
export const azureFoundryResource = (
  storedBaseURL: string,
):
  | { ok: true; resource: AzureFoundryResource }
  | { ok: false; error: string } => {
  const normalized = normalizeAzureFoundryBaseURL(storedBaseURL);
  if (!normalized.ok) {
    return normalized;
  }
  const { hostname } = new URL(normalized.baseURL);
  const name = hostname.split(".").at(0);
  // SAFETY of the panic: the host rule admits only `<label>.<azure zone>`.
  return name === undefined || name.length === 0
    ? panic("A normalized Azure host has a resource label")
    : { ok: true, resource: { host: hostname, name } };
};

/**
 * One deployment an organization runs: its name (the request's `model`),
 * the family the admin chose for it, and the model Azure reported serving at
 * the last validation, absent when the reply named none.
 */
export type AzureFoundryDeployment = {
  name: string;
  family: AzureFoundryModelFamily;
  servedModel?: string | undefined;
};

/**
 * The deployments an admin lists in settings: Azure's deployment name and
 * the model family the admin says it serves. Validation calls each on its
 * family's API before any is stored.
 */
export const azureFoundryDeploymentsInputSchema = v.pipe(
  v.array(
    v.object({
      name: v.pipe(
        v.string(),
        v.maxLength(64),
        v.regex(new RegExp(AZURE_FOUNDRY_DEPLOYMENT_NAME_PATTERN, "u")),
      ),
      family: v.picklist(AZURE_FOUNDRY_MODEL_FAMILIES),
    }),
  ),
  v.minLength(1),
  v.maxLength(AZURE_FOUNDRY_MAX_DEPLOYMENTS),
);

export type AzureFoundryDeploymentInput = v.InferOutput<
  typeof azureFoundryDeploymentsInputSchema
>[number];

/**
 * Whether an organization's Azure AI Foundry config can run, and where. A
 * config saved before deployments were validated has none recorded, and one
 * whose stored endpoint fails the host rule must not be sent to: both load,
 * and the settings page asks the admin to validate them again.
 */
export type AzureFoundryConfigState =
  | {
      status: "validated";
      deployments: readonly AzureFoundryDeployment[];
      resource: AzureFoundryResource;
    }
  | {
      status: "needs-validation";
      reason: "deployments-missing" | "endpoint-invalid";
    };

export const azureFoundryConfigState = (config: {
  baseURL: string;
  deployments?: readonly AzureFoundryDeployment[] | undefined;
}): AzureFoundryConfigState => {
  const resource = azureFoundryResource(config.baseURL);
  if (!resource.ok) {
    return { status: "needs-validation", reason: "endpoint-invalid" };
  }
  if (config.deployments === undefined || config.deployments.length === 0) {
    return { status: "needs-validation", reason: "deployments-missing" };
  }
  return {
    status: "validated",
    deployments: config.deployments,
    resource: resource.resource,
  };
};

/**
 * A deployment as its capabilities are read: its family, and the catalog
 * model it serves when what Azure reported maps to one.
 */
export const azureFoundryDeploymentModel = ({
  name,
  family,
  servedModel,
}: AzureFoundryDeployment): AzureFoundryDeploymentModel => ({
  provider: "azure_foundry",
  family,
  catalogModelId: azureFoundryCatalogModelId({
    family,
    deploymentName: name,
    servedModel,
  }),
});

/** The validated deployment named `name`, if the organization runs one. */
export const findAzureFoundryDeployment = (
  state: AzureFoundryConfigState,
  name: string,
): AzureFoundryDeployment | undefined =>
  state.status === "validated"
    ? state.deployments.find((deployment) => deployment.name === name)
    : undefined;

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
};
