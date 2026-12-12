import type { Middleware } from "@/api/http/route";

export type CorsPolicy = {
  /** Origins allowed to read credentialed answers. */
  readonly isAllowedOrigin: (origin: string) => boolean;
  readonly methods: readonly string[];
  readonly allowedHeaders: readonly string[];
  readonly exposedHeaders: readonly string[];
  readonly maxAgeSeconds: number;
};

const appendVary = (headers: Headers, ...fields: readonly string[]): void => {
  const vary = headers.get("vary");
  if (vary === null) {
    headers.set("vary", fields.join(", "));
    return;
  }
  const present = new Set(
    vary
      .split(",")
      .map((field) => field.trim().toLowerCase())
      .filter((field) => field !== ""),
  );
  for (const field of fields) {
    if (!present.has(field.toLowerCase())) {
      headers.append("vary", field);
      present.add(field.toLowerCase());
    }
  }
};

/**
 * Adds `names` to the comma-separated `Access-Control-Expose-Headers` value,
 * keeping the names a handler already exposed (a library answering with a
 * challenge exposes `WWW-Authenticate` itself).
 */
const deduplicateHeaderNames = (names: readonly string[]): string[] => {
  const deduped: string[] = [];
  const present = new Set<string>();
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed === "") {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (!present.has(lower)) {
      present.add(lower);
      deduped.push(trimmed);
    }
  }
  return deduped;
};

const appendExposedHeaders = (
  headers: Headers,
  names: readonly string[],
  defaultHeaderValue: string,
): void => {
  const existing = headers.get("access-control-expose-headers");
  if (existing === null || existing.trim() === "") {
    headers.set("access-control-expose-headers", defaultHeaderValue);
    return;
  }
  const exposed = existing
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const present = new Set(exposed.map((name) => name.toLowerCase()));
  for (const name of names) {
    const lower = name.toLowerCase();
    if (!present.has(lower)) {
      exposed.push(name);
      present.add(lower);
    }
  }
  headers.set("access-control-expose-headers", exposed.join(", "));
};

const isPreflight = (request: Request): boolean =>
  request.method === "OPTIONS" &&
  request.headers.has("access-control-request-method");

/**
 * Credentialed CORS for browser callers on an allowed origin. A preflight is
 * answered here for any path; a route that owns its CORS (the MCP transports,
 * which answer any origin without credentials) is passed through untouched.
 */
export const cors = (policy: CorsPolicy): Middleware => {
  const allowMethods = policy.methods.join(", ");
  const allowHeaders = policy.allowedHeaders.join(", ");
  const defaultExposedHeaders = deduplicateHeaderNames(
    policy.exposedHeaders,
  ).join(", ");
  // A preflight's answer is the same for every allowed origin but the origin
  // itself, so its headers are built once.
  const preflightVary =
    "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";
  const allowedPreflight: [string, string][] = [
    ["vary", preflightVary],
    ["access-control-allow-credentials", "true"],
    ["access-control-allow-methods", allowMethods],
    ["access-control-allow-headers", allowHeaders],
    ["access-control-max-age", String(policy.maxAgeSeconds)],
  ];
  return async (ctx, inner) => {
    if (ctx.routeEntry?.definition.cors === "own") {
      return await inner();
    }
    const origin = ctx.request.headers.get("origin");
    const allowed = origin !== null && policy.isAllowedOrigin(origin);

    if (isPreflight(ctx.request)) {
      return new Response(null, {
        status: 204,
        headers: allowed
          ? [...allowedPreflight, ["access-control-allow-origin", origin]]
          : [["vary", preflightVary]],
      });
    }

    // Edited in place, as every stage edits its answer (see
    // `setResponseHeaders`).
    const response = await inner();
    const { headers } = response;
    appendVary(headers, "Origin");
    if (allowed) {
      headers.set("access-control-allow-origin", origin);
      headers.set("access-control-allow-credentials", "true");
      appendExposedHeaders(
        headers,
        policy.exposedHeaders,
        defaultExposedHeaders,
      );
    }
    return response;
  };
};
