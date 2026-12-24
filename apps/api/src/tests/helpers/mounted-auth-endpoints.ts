import { getAuth } from "@/api/lib/auth";

/** The library's types leave out that an endpoint only the server calls has no path. */
type AuthEndpoint = {
  path?: string;
  options: {
    method: string | readonly string[];
    metadata?: object;
  };
};

export type MountedAuthEndpoint = { path: string; method: string };

const endpointsOf = ({ path, options }: AuthEndpoint): MountedAuthEndpoint[] =>
  path === undefined || path.startsWith("/scim/")
    ? []
    : [options.method].flat().map((method) => ({ path, method }));

/**
 * Every endpoint the auth server registers under a path, once per method,
 * read from the server itself. A path the server disables for HTTP callers
 * is among them and answers 404. SCIM takes no cookies.
 */
export const mountedAuthEndpoints = (): MountedAuthEndpoint[] =>
  Object.values<AuthEndpoint>(getAuth().api).flatMap(endpointsOf);

const isServerOnly = ({ options: { metadata } }: AuthEndpoint) =>
  metadata !== undefined &&
  "SERVER_ONLY" in metadata &&
  metadata.SERVER_ONLY === true;

/** The mounted endpoints the auth server answers over HTTP. */
export const servedAuthEndpoints = (): MountedAuthEndpoint[] => {
  const { api, options } = getAuth();
  const disabled = new Set<string>(options.disabledPaths);
  return Object.values<AuthEndpoint>(api)
    .filter((endpoint) => !isServerOnly(endpoint))
    .flatMap(endpointsOf)
    .filter(({ path }) => !disabled.has(path));
};
