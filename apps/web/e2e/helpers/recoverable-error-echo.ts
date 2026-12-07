import type { BrowserContext, Page } from "@playwright/test";

import {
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
    ({ eventName, tag }) => {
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
        // oxlint-disable-next-line no-console -- test-only echo: the e2e browser-error checks read console errors, and the app itself never logs
        console.error(`[${tag}] ${message}`);
      });
    },
    { eventName: RECOVERABLE_ERROR_EVENT, tag: RECOVERABLE_ERROR_ECHO_TAG },
  );
};
