// parser-output-unchanged: tracks exception capture ownership in async context only; parser values are unchanged.
import type {
  ExceptionScope,
  HandlerExceptionScope,
  RequestExceptionScope,
} from "@stll/errors";
import { getExceptionScopes as getInheritedExceptionScopes } from "@stll/errors/exception-scope-context";

import { getMountedRequestRoute } from "@/api/lib/observability/request-context";

export { withExceptionScope } from "@stll/errors/exception-scope-context";

export const getRequestExceptionScopes = (): readonly ExceptionScope[] => {
  const mountedRoute = getMountedRequestRoute();
  return getInheritedExceptionScopes().map((scope) => {
    if (scope.type !== "request" || mountedRoute === undefined) {
      return scope;
    }
    const wildcard = scope.routeTemplate.indexOf("*");
    if (
      wildcard === -1 ||
      !mountedRoute.startsWith(scope.routeTemplate.slice(0, wildcard))
    ) {
      return scope;
    }
    return { ...scope, routeTemplate: mountedRoute };
  });
};

export const getExceptionScope = (): ExceptionScope | undefined =>
  getRequestExceptionScopes().at(-1);

const isRequestScope = (
  scope: ExceptionScope,
): scope is RequestExceptionScope => scope.type === "request";

/**
 * The route template of the request in flight, as the request pipeline
 * declared it (a mounted sub-route resolved); undefined outside a request.
 */
export const getRequestRouteScope = (): RequestExceptionScope | undefined =>
  getRequestExceptionScopes().findLast(isRequestScope);

const isHandlerScope = (
  scope: ExceptionScope,
): scope is HandlerExceptionScope => scope.type === "handler";

/**
 * Where the work in flight came from, as log attributes: the request's route
 * and the innermost handler (an MCP tool call is `mcp.tool.<mode>.<tool>`).
 * Work that outlives its request keeps the scopes it started under, so a
 * detached read still names the call that started it.
 */
export const requestOriginAttributes = () => {
  const scopes = getRequestExceptionScopes();
  const route = scopes.findLast(isRequestScope);
  return {
    "http.method": route?.method ?? "none",
    "http.route": route?.routeTemplate ?? "unmounted",
    "handler.id": scopes.findLast(isHandlerScope)?.handlerId ?? "none",
  };
};
