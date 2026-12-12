import { panic } from "better-result";

export const HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

type Route = { readonly method: HttpMethod; readonly path: string };
export type PathRoutes<T extends Route> = {
  readonly pattern: string;
  readonly byMethod: ReadonlyMap<HttpMethod, T>;
};
type Middleware<T> = (
  ctx: T,
  inner: (replacement?: T) => Promise<Response>,
) => Promise<Response>;

export type Next<T> = (ctx: T) => Promise<Response>;

/**
 * The stages folded into one function when the app is built, outermost
 * first. A request then runs each stage once with no per-stage wrapper of its
 * own: the pipeline is about twenty stages deep, and an awaiting wrapper per
 * stage per request was a fifth of the time of a request that never reaches a
 * handler.
 */
export const chain = <T>(
  stages: readonly Middleware<T>[],
  last: Next<T>,
): Next<T> => {
  let next = last;
  for (const stage of stages.toReversed()) {
    const inner = next;
    next = async (ctx) =>
      stage(ctx, async (replacement) => inner(replacement ?? ctx));
  }
  return next;
};

const methodByName = new Map<string, HttpMethod>(
  HTTP_METHODS.map((method) => [method, method]),
);

export const entryFor = <T extends Route>(
  routes: PathRoutes<T> | undefined,
  method: string,
) => {
  const key = method === "HEAD" ? "GET" : methodByName.get(method);
  return key === undefined ? undefined : routes?.byMethod.get(key);
};

export const indexRoutes = <T extends Route>(
  routes: readonly T[],
): Map<string, PathRoutes<T>> => {
  const byPath = new Map<string, Map<HttpMethod, T>>();
  for (const entry of routes) {
    const methods = byPath.get(entry.path) ?? new Map<HttpMethod, T>();
    if (methods.has(entry.method)) {
      panic(`Route ${entry.method} ${entry.path} is mounted twice`);
    }
    methods.set(entry.method, entry);
    byPath.set(entry.path, methods);
  }
  return new Map(
    [...byPath].map(([pattern, byMethod]) => [pattern, { pattern, byMethod }]),
  );
};
