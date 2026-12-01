import type { RouteEffect } from "@/api/http/route";

/**
 * Runs a route's work under its declared effect. Production installs none:
 * the work runs as it is. Route tests install one that runs a declared read
 * with the database read only, so a read that writes fails where it runs.
 */
type RouteEffectProbe = {
  /** Runs the route's work up to its finished response, status included. */
  run: (
    route: { method: string; path: string; effect: RouteEffect },
    work: () => Promise<Response>,
  ) => Promise<Response>;
  /** Runs request bookkeeping that is not the route's own effect. */
  outside: <T>(work: () => Promise<T>) => Promise<T>;
};

let installed: RouteEffectProbe | undefined;

/** Installs the probe for this process; the returned function removes it. */
export const installRouteEffectProbe = (probe: RouteEffectProbe) => {
  installed = probe;
  return () => {
    if (installed === probe) {
      installed = undefined;
    }
  };
};

export const runUnderRouteEffect = async (
  route: { method: string; path: string; effect: RouteEffect },
  work: () => Promise<Response>,
): Promise<Response> =>
  installed === undefined ? await work() : await installed.run(route, work);

/**
 * Runs a credential's own bookkeeping (session activity, API key use),
 * which any signed-in request may write, outside the route's declared effect.
 */
export const runOutsideRouteEffect = async <T>(
  work: () => Promise<T>,
): Promise<T> =>
  installed === undefined ? await work() : await installed.outside(work);
