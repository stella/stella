import { getAuth } from "@/api/lib/auth";

/** The library's types leave out that an endpoint only the server calls has no path. */
type AuthEndpoint = {
  path?: string;
  options: { method: string | readonly string[] };
};

export type MountedAuthEndpoint = { path: string; method: string };

/**
 * Every endpoint the auth server registers under a path, once per method,
 * read from the server itself. A path the server disables for HTTP callers
 * is among them and answers 404. SCIM takes no cookies.
 */
export const mountedAuthEndpoints = (): MountedAuthEndpoint[] => {
  const endpoints: MountedAuthEndpoint[] = [];
  for (const { path, options } of Object.values<AuthEndpoint>(getAuth().api)) {
    if (path === undefined || path.startsWith("/scim/")) {
      continue;
    }
    for (const method of [options.method].flat()) {
      endpoints.push({ path, method });
    }
  }
  return endpoints;
};
