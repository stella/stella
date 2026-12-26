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
import { azureFoundryEndpoint } from "@stll/api-contract/organization-ai-endpoint";
import type { OrganizationAIEndpointResult } from "@stll/api-contract/organization-ai-endpoint";

import { parseSafeOutboundUrl } from "@/api/lib/safe-outbound-fetch";

/**
 * The API version every request sends. The TanStack Azure adapter always
 * appends `api-version` (its client refuses an empty one), and Azure's `/v1`
 * surface accepts only `v1` there: a dated version is refused ("API version
 * not supported"). A version stored by an older config is therefore ignored.
 */
export const AZURE_FOUNDRY_API_VERSION = "v1";

/**
 * An endpoint in its stored shape (`azureFoundryEndpoint`), refused when it
 * is no address the API may send to.
 */
export const normalizeAzureFoundryBaseURL = (
  rawEndpoint: string,
): OrganizationAIEndpointResult => {
  const safeURL = parseSafeOutboundUrl(rawEndpoint.trim());
  return Result.isError(safeURL)
    ? {
        ok: false,
        error: safeURL.error.message.replace(/^URL\b/u, "Endpoint"),
      }
    : azureFoundryEndpoint(safeURL.value);
};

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
