import {
  freshSessionMiddleware,
  requestOnlySessionMiddleware,
  sensitiveSessionMiddleware,
  sessionMiddleware,
} from "better-auth/api";

import { getAuth } from "@/api/lib/auth";
import type { createAuth } from "@/api/lib/auth";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

/** The library's types leave out that an endpoint only the server calls has no path. */
type AuthEndpoint = {
  path?: string;
  options: {
    method: string | readonly string[];
    metadata?: object;
    use?: unknown;
  };
};

type AuthServer = Pick<ReturnType<typeof createAuth>, "api" | "options">;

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

const servedEndpoints = ({ api, options }: AuthServer) => {
  const disabled = new Set<string>(options.disabledPaths);
  return Object.values<AuthEndpoint>(api).filter(
    (endpoint) =>
      !isServerOnly(endpoint) &&
      endpoint.path !== undefined &&
      !disabled.has(endpoint.path),
  );
};

/** The mounted endpoints the auth server answers over HTTP. */
export const servedAuthEndpoints = (
  server: AuthServer = getAuth(),
): MountedAuthEndpoint[] => servedEndpoints(server).flatMap(endpointsOf);

/** The library's steps that refuse a request without a session. */
const SESSION_STEPS: ReadonlySet<unknown> = new Set([
  freshSessionMiddleware,
  requestOnlySessionMiddleware,
  sensitiveSessionMiddleware,
  sessionMiddleware,
]);

/** Whether one of the steps, or one a step itself runs after, does. */
const refusesWithoutSession = (steps: unknown): boolean =>
  isUnknownArray(steps) &&
  steps.some(
    (step) =>
      SESSION_STEPS.has(step) ||
      (typeof step === "function" &&
        "options" in step &&
        isRecord(step.options) &&
        refusesWithoutSession(step.options["use"])),
  );

/**
 * The served paths, SCIM included, whose endpoint runs none of the library's
 * session steps: it needs no session, or reads one in its own handler.
 */
export const authPathsWithoutSessionStep = (server: AuthServer): string[] =>
  servedEndpoints(server).flatMap(({ path, options }) =>
    path === undefined || refusesWithoutSession(options.use) ? [] : [path],
  );
