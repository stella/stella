/**
 * Path prefix shared by the REST router and direct-fetch clients. Its own
 * module so bundles that need only the prefix (the desktop's harness
 * sidecar and web startup) do not pull in the whole contract.
 */
export const STELLA_API_VERSION_PREFIX = "/v1" as const;

export const MCP_APP_SANDBOX_PATH = "/mcp-app-sandbox" as const;

export const buildVersionedApiUrl = (
  origin: string,
  path: `/${string}`,
): string =>
  `${origin.endsWith("/") ? origin.slice(0, -1) : origin}${STELLA_API_VERSION_PREFIX}${path}`;
