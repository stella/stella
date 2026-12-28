import type { ConsoleMessage, Page, Response } from "@playwright/test";
import { expect } from "@playwright/test";

import {
  SESSION_REFUSED,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const REFUSED_STATUS = 401;
const REFUSED_CONSOLE_ERROR =
  /^Failed to load resource: the server responded with a status of 401 \(Unauthorized\)$/u;

const repeatedConsoleErrors = new WeakSet<ConsoleMessage>();

export const isRepeatedSessionRefusal = (message: ConsoleMessage): boolean =>
  repeatedConsoleErrors.has(message);

const requestOf = (response: Response) =>
  `${response.request().method()} ${response.url()}`;

const isRefusal = (response: Response) =>
  response.status() === REFUSED_STATUS &&
  response.headers()[SESSION_REFUSED_HEADER] === SESSION_REFUSED;

/**
 * Runs `change`, which replaces the page's session. A request already on its
 * way still names the session before: the server refuses it without running
 * it, and the page sends it once more (`src/lib/account/session-fetch.ts`).
 * The browser logs such a refusal on some runs only. It is no error of the
 * page once the same request was answered; one that never was stays an error.
 */
export const whileSessionIsReplaced = async <T>(
  page: Page,
  change: () => Promise<T>,
): Promise<T> => {
  const responses: Response[] = [];
  const consoleErrors: ConsoleMessage[] = [];
  const onResponse = (response: Response) => {
    responses.push(response);
  };
  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === "error") {
      consoleErrors.push(message);
    }
  };
  /** The refusals nothing answered yet: each needs a later answer of its own. */
  const unanswered = () => {
    const left: Response[] = [];
    for (const response of responses) {
      if (isRefusal(response)) {
        left.push(response);
      } else if (response.ok()) {
        const index = left.findIndex(
          (refusal) => requestOf(refusal) === requestOf(response),
        );
        left.splice(index, index === -1 ? 0 : 1);
      }
    }
    return left;
  };
  page.on("response", onResponse);
  page.on("console", onConsole);
  try {
    const result = await change();
    await expect
      .poll(() => unanswered().map(requestOf), {
        message: "a request the replaced session refused is sent once more",
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      })
      .toEqual([]);
    for (const refusal of responses.filter(isRefusal)) {
      const logged = consoleErrors.find(
        (message) =>
          message.location().url === refusal.url() &&
          REFUSED_CONSOLE_ERROR.test(message.text()) &&
          !repeatedConsoleErrors.has(message),
      );
      if (logged !== undefined) {
        repeatedConsoleErrors.add(logged);
      }
    }
    return result;
  } finally {
    page.off("response", onResponse);
    page.off("console", onConsole);
  }
};
