import {
  RECOVERABLE_ERROR_EVENT,
  type RecoverableErrorEventDetail,
} from "@/lib/analytics/recoverable-error-event";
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
 *
 * The page still learns of the error through a window event: a global
 * `reportError` would reach the analytics SDK's own unhandled-error capture
 * and send the error a second time under an automatic key.
 */
export const createRootRecoverableErrorHandler =
  (
    readAnalytics: () => Pick<Analytics, "captureError">,
    events: Pick<EventTarget, "dispatchEvent">,
  ) =>
  (error: unknown, { componentStack }: { componentStack?: string }): void => {
    const recovered = withComponentStack(error, componentStack);
    readAnalytics().captureError(recovered, {
      fingerprintKey: "hydrate:onRecoverableError",
      scope: { type: "handler", handlerId: "hydrate:onRecoverableError" },
    });
    events.dispatchEvent(
      new CustomEvent<RecoverableErrorEventDetail>(RECOVERABLE_ERROR_EVENT, {
        detail: {
          message:
            recovered instanceof Error ? recovered.message : String(recovered),
        },
      }),
    );
  };
