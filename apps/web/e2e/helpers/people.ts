import type { APIRequestContext, Browser } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import {
  API_REQUEST_TIMEOUT_MS,
  E2E_API_ORIGIN,
  withStaleSocketRetry,
} from "./api";
import { e2eEnv } from "./env";
import { newWatchedContext } from "./storm-watch-fixture";
import type { BrowserErrorCollector } from "./test";

type OpenBrowserOfOptions = {
  /** `null` for somebody who has not signed in yet. */
  api: APIRequestContext | null;
  browser: Browser;
  browserErrors: BrowserErrorCollector;
};

/** A browser of its own for one person, on the desktop the journeys' own page
 *  has: what a screen offers must not follow the machine that runs the test. */
export const openBrowserOf = async ({
  api,
  browser,
  browserErrors,
}: OpenBrowserOfOptions) => {
  const context = await newWatchedContext(browser, {
    baseURL: e2eEnv.webOrigin,
    userAgent: devices["Desktop Chrome"].userAgent,
    storageState:
      api === null ? { cookies: [], origins: [] } : await api.storageState(),
  });
  const page = await context.newPage();
  const detachErrors = browserErrors.trackPage(page);
  return {
    context,
    page,
    close: async () => {
      detachErrors();
      await context.close();
    },
  };
};

type ApiCall = {
  method: "GET" | "POST";
  path: string;
  data?: Record<string, unknown>;
};

/** The status and body of a call, whether it is refused or not. */
export const apiAnswer = async (
  api: APIRequestContext,
  { method, path, data }: ApiCall,
) => {
  const send = async () =>
    await api.fetch(`${E2E_API_ORIGIN}/v1${path}`, {
      method,
      timeout: API_REQUEST_TIMEOUT_MS,
      ...(data === undefined ? {} : { data }),
    });
  const response =
    method === "GET" ? await withStaleSocketRetry(send) : await send();
  const answer = { status: response.status(), body: await response.text() };
  await response.dispose();
  return answer;
};
