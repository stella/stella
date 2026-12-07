import type { Analytics } from "@/lib/analytics/types";

/**
 * React's production message for a recovered render (a hydration mismatch,
 * for one) names no component; its component stack does.
 */
const withComponentStack = (error: unknown, componentStack?: string) =>
  componentStack && error instanceof Error
    ? new Error(`${error.message}${componentStack}`, { cause: error })
    : error;

/**
 * A route that failed on the server renders its error component there, so the
 * client's hydration throws the route's error and React reports it here,
 * wrapped, before the route boundary catches it. Without a declared key, the
 * route error's own message would key a new issue for each failing page.
 */
export const createRootRecoverableErrorHandler =
  (readAnalytics: () => Pick<Analytics, "captureError">) =>
  (error: unknown, { componentStack }: { componentStack?: string }): void => {
    readAnalytics().captureError(withComponentStack(error, componentStack), {
      fingerprintKey: "hydrate:onRecoverableError",
      scope: { type: "handler", handlerId: "hydrate:onRecoverableError" },
    });
  };
