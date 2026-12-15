import type { BrowserContext, Page } from "@playwright/test";

import {
  ACTION_FAILURE_EVENT,
  RECOVERABLE_ERROR_ECHO_TAG,
  RECOVERABLE_ERROR_EVENT,
} from "../../src/lib/analytics/recoverable-error-event";

/**
 * Echo every render error React recovered from (a hydration mismatch, a route
 * that failed on the server) as a console error, so the browser-error checks
 * fail on it. The app captures such an error once with its declared key and
 * then only dispatches a window event: it never surfaces as a `pageerror`.
 * Install it on a page before the page's first navigation.
 */
export const installRecoverableErrorEcho = async (
  target: Pick<BrowserContext | Page, "addInitScript">,
) => {
  await target.addInitScript(
    ({ eventName, tag, actionFailure }) => {
      window.addEventListener(actionFailure, (event) => {
        const area: unknown =
          event instanceof CustomEvent ? event.detail : undefined;
        const label =
          typeof area === "string" && /^[a-z-]{1,40}$/u.test(area)
            ? area
            : "unknown";
        console.error(`[action-failure] ${label}`);
      });
      window.addEventListener(eventName, (event) => {
        const detail: unknown =
          event instanceof CustomEvent ? event.detail : undefined;
        const message =
          typeof detail === "object" &&
          detail !== null &&
          "message" in detail &&
          typeof detail.message === "string"
            ? detail.message
            : "";
        console.error(`[${tag}] ${message}`);
      });
    },
    {
      actionFailure: ACTION_FAILURE_EVENT,
      eventName: RECOVERABLE_ERROR_EVENT,
      tag: RECOVERABLE_ERROR_ECHO_TAG,
    },
  );
};
