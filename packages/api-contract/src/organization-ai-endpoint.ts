export type OrganizationAIEndpointResult =
  { ok: true; baseURL: string } | { ok: false; error: string };

/**
 * The address an OpenAI-compatible server's base URL names, `<origin><path>`
 * without a trailing slash: the form it is stored in and a key belongs to.
 */
export const openAICompatibleEndpoint = (
  url: URL,
): OrganizationAIEndpointResult => {
  if (url.username !== "" || url.password !== "") {
    return { ok: false, error: "Endpoint must not contain credentials" };
  }
  if (url.search !== "" || url.hash !== "") {
    return {
      ok: false,
      error: "Endpoint must not include query parameters or fragments",
    };
  }
  return {
    ok: true,
    baseURL: `${url.origin}${trimTrailingSlashes(url.pathname)}`,
  };
};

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

/**
 * Normalize an Azure OpenAI or Azure AI Foundry endpoint to the stored shape,
 * `https://<resource host>/openai`. Every accepted form names one resource:
 * the resource root, its `/openai` or `/openai/v1` path, or a Foundry project
 * endpoint (`/api/projects/<project>`, optionally with `/openai` or
 * `/openai/v1`). A project endpoint is reduced to its resource, because
 * deployments belong to the resource, and the project path's own `/v1`
 * surface refuses the `api-version` parameter the adapter always sends.
 */
export const azureFoundryEndpoint = (
  url: URL,
): OrganizationAIEndpointResult => {
  const host = url.hostname.toLowerCase();
  if (!hasSuffix(host, AZURE_FOUNDRY_HOST_SUFFIXES)) {
    return {
      ok: false,
      error:
        "Endpoint must be an Azure OpenAI or Azure AI Foundry host " +
        "(*.openai.azure.com, *.cognitiveservices.azure.com or " +
        "*.services.ai.azure.com)",
    };
  }
  if (url.search || url.hash) {
    return {
      ok: false,
      error: "Endpoint must not include query parameters or fragments",
    };
  }
  if (url.port !== "") {
    return { ok: false, error: "Endpoint must not include a port" };
  }

  const shape = endpointPathShape(trimTrailingSlashes(url.pathname));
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

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
};
