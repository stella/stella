import type { AnyRoute, RouteComponent } from "@tanstack/react-router";

/*
 * Reads a router's routes for their split pending views. The server's renderer
 * imports this, so it stays free of app modules: the app reads its environment
 * when it loads.
 */

export const isRoute = (value: unknown): value is AnyRoute =>
  typeof value === "object" &&
  value !== null &&
  "options" in value &&
  "isRoot" in value;

// The router types its route map by the generated ids, so it is read here as
// the plain object it is at runtime.
export const routeById = (
  routesById: object,
  id: string,
): AnyRoute | undefined => {
  const route: unknown = Reflect.get(routesById, id);
  return isRoute(route) ? route : undefined;
};

// TanStack Router wraps code-split `pendingComponent` exports in
// `lazyRouteComponent(...)`, which does not copy the `framePendingView`
// symbol onto the wrapper function. Every page route's `pendingComponent`
// is enforced to be a `framePendingView` by the `route-pending-component`
// lint rule; the own `preload` property distinguishes a router-split lazy
// wrapper from an unmarked inline component (and survives minification and
// post-load `preload = undefined` cleanup). A layout's `LeafPendingView` is
// never split (`route-code-splitting.ts`), so it is never taken for a page's.
type SplitLazyPendingComponent = RouteComponent & {
  preload?: (() => Promise<void>) | undefined;
};

export const isSplitLazyPendingComponent = (
  value: unknown,
): value is SplitLazyPendingComponent =>
  typeof value === "function" && Object.hasOwn(value, "preload");

/** The matched routes whose pending view is split, and how each one loads. */
export const splitPendingViews = (
  routesById: object,
  matches: readonly { routeId: string }[],
): { routeId: string; load: () => Promise<void> }[] =>
  matches.flatMap(({ routeId }) => {
    const view = routeById(routesById, routeId)?.options.pendingComponent;
    return isSplitLazyPendingComponent(view) && view.preload !== undefined
      ? [{ routeId, load: view.preload }]
      : [];
  });

/**
 * One router's route with no pending view of its own, so the default one is
 * drawn for it. The route itself, which every router shares, keeps its view.
 */
export const withoutPendingView = (
  routesById: object,
  routeId: string,
): object => {
  const route = routeById(routesById, routeId);
  if (route === undefined) {
    return routesById;
  }
  const bare: unknown = Object.create(route, {
    options: { value: { ...route.options, pendingComponent: undefined } },
  });
  return { ...routesById, [routeId]: bare };
};
