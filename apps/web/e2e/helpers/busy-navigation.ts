import type { ConsoleMessage, Page, Response } from "@playwright/test";
import { setTimeout as sleep } from "node:timers/promises";

import { isSsrBusyCause, SSR_BUSY_CAUSE_HEADER } from "../../src/ssr-busy";

const MAX_NAVIGATION_ATTEMPTS = 3;
const BUSY_STATUS = 503;
const BUSY_CONSOLE_MESSAGE =
  /^Failed to load resource: the server responded with a status of 503 \(Service Unavailable\)$/u;

const retriedConsoleErrors = new WeakSet<ConsoleMessage>();

export const isRetriedBusyNavigationError = (
  message: ConsoleMessage,
): boolean => retriedConsoleErrors.has(message);

const busyNavigationHint = (response: Response) => {
  if (response.status() !== BUSY_STATUS) {
    return null;
  }
  const headers = response.headers();
  const cause = headers[SSR_BUSY_CAUSE_HEADER.toLowerCase()];
  const retryAfter = headers["retry-after"];
  // The SSR refusal sends Retry-After as whole seconds.
  if (
    !isSsrBusyCause(cause) ||
    retryAfter === undefined ||
    !/^\d+$/u.test(retryAfter)
  ) {
    return null;
  }
  const waitMs = Number(retryAfter) * 1000;
  return Number.isSafeInteger(waitMs) ? { cause, waitMs } : null;
};

/** Retry the SSR server's explicit busy response within one navigation budget. */
export const gotoWithBusyRetry = async (
  page: Page,
  path: string,
  timeoutMs: number,
): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 1; attempt <= MAX_NAVIGATION_ATTEMPTS; attempt += 1) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) {
      throw new Error(`Navigation timed out while waiting to load ${path}`);
    }

    const consoleErrors: ConsoleMessage[] = [];
    const capture = (message: ConsoleMessage) => {
      if (
        message.type() === "error" &&
        BUSY_CONSOLE_MESSAGE.test(message.text())
      ) {
        consoleErrors.push(message);
      }
    };
    page.on("console", capture);
    let response: Response | null;
    try {
      response = await page.goto(path, {
        waitUntil: "domcontentloaded",
        timeout: remaining,
      });
    } finally {
      page.off("console", capture);
    }

    if (response?.ok()) {
      return;
    }
    const hint = response === null ? null : busyNavigationHint(response);
    if (response === null || hint === null) {
      throw new Error(
        `Navigation to ${path} returned ${response?.status() ?? "no response"}`,
      );
    }
    if (
      attempt === MAX_NAVIGATION_ATTEMPTS ||
      hint.waitMs >= deadline - performance.now()
    ) {
      throw new Error(
        `Navigation to ${path} remained busy (${hint.cause}) after ${attempt} attempt(s)`,
      );
    }
    // Mark only the console error produced during this navigation, for the
    // exact response URL whose busy hint we are acting on.
    const refusedUrl = response.url();
    const retriedError = consoleErrors.find(
      (message) => message.location().url === refusedUrl,
    );
    if (retriedError !== undefined) {
      retriedConsoleErrors.add(retriedError);
    }
    process.stderr.write(
      `[e2e navigation] SSR busy (${hint.cause}); retry ${attempt} in ${hint.waitMs}ms\n`,
    );
    await sleep(hint.waitMs);
  }
};
