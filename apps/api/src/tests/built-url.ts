import {
  EDGE_REQUEST_LIMITS,
  LONGEST_API_MOUNT_PREFIX,
} from "@stll/api-contract/edge-request-limits";

import { apiRoutes } from "@/api/api-routes";

/**
 * What a URL the API built and handed out means to the edge and to the route
 * that serves it: the encoded bytes of its path behind the longest mount
 * prefix and of its query, and whether the route's own schemas accept what
 * it carries.
 */
export type BuiltUrlCheck = {
  /** Encoded path bytes as served behind `LONGEST_API_MOUNT_PREFIX`. */
  edgePathBytes: number;
  /** Encoded query string bytes, without the `?`. */
  edgeQueryBytes: number;
  /** Whether the edge passes the path and the query. */
  fitsEdge: boolean;
  /** Whether the route's path and query schemas accept what the URL carries. */
  paramsAccepted: boolean;
};

/** A query string as a route schema reads it: repeated keys as lists. */
const queryInput = (search: URLSearchParams) => {
  const input: Record<string, string | string[]> = {};
  for (const key of new Set(search.keys())) {
    const values = search.getAll(key);
    input[key] = values.length === 1 ? (values[0] ?? "") : values;
  }
  return input;
};

type QuerySchema = NonNullable<
  (typeof apiRoutes)[number]["definition"]["config"]["query"]
>;

/** Whether a route accepts a URL's query; one it reads no schema for accepts none. */
const acceptsQuery = async (
  schema: QuerySchema | undefined,
  search: URLSearchParams,
): Promise<boolean> => {
  if (search.size === 0) {
    return true;
  }
  if (schema === undefined) {
    return false;
  }
  const parsed = await schema["~standard"].validate(queryInput(search));
  return parsed.issues === undefined;
};

const routeFor = (method: string, routePath: string) =>
  apiRoutes.find(
    (entry) => entry.method === method && entry.path === routePath,
  );

/**
 * Check a built URL against the route that serves it. `apiBaseUrl` is the
 * API base the URL was built on, so its own path (a mount) is replaced by
 * the longest one a deployment uses.
 */
export const checkBuiltUrl = async ({
  url,
  apiBaseUrl,
  method,
  routePath,
}: {
  url: string;
  apiBaseUrl: string;
  method: string;
  routePath: string;
}): Promise<BuiltUrlCheck> => {
  const built = new URL(url);
  const basePath = new URL(apiBaseUrl).pathname.replace(/\/$/u, "");
  const routeRelative = built.pathname.slice(basePath.length);
  const edgePath = `${LONGEST_API_MOUNT_PREFIX}${routeRelative}`;
  const edgePathBytes = new TextEncoder().encode(edgePath).byteLength;
  const edgeQueryBytes = new TextEncoder().encode(
    built.search.slice(1),
  ).byteLength;

  const patternSegments = routePath.split("/");
  const segments = routeRelative.split("/");
  const params: Record<string, string> = {};
  let matches = patternSegments.length === segments.length;
  for (const [index, pattern] of patternSegments.entries()) {
    const segment = segments[index] ?? "";
    if (pattern.startsWith(":")) {
      params[pattern.slice(1).replace(/\?$/u, "")] =
        decodeURIComponent(segment);
    } else if (pattern !== segment) {
      matches = false;
    }
  }
  const route = routeFor(method, routePath);
  const schema = route?.definition.config.params;
  const parsed =
    schema === undefined
      ? undefined
      : await schema["~standard"].validate(params);
  const querySchema = route?.definition.config.query;
  const queryAccepted = await acceptsQuery(querySchema, built.searchParams);
  const paramsAccepted =
    matches &&
    route !== undefined &&
    parsed?.issues === undefined &&
    queryAccepted;
  return {
    edgePathBytes,
    edgeQueryBytes,
    fitsEdge:
      edgePathBytes <= EDGE_REQUEST_LIMITS.uriPathBytes &&
      edgeQueryBytes <= EDGE_REQUEST_LIMITS.queryStringBytes,
    paramsAccepted,
  };
};
