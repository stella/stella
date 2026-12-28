import { expect } from "@playwright/test";
import type { APIRequestContext, Browser } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import {
  API_REQUEST_TIMEOUT_MS,
  E2E_API_ORIGIN,
  withStaleSocketRetry,
} from "./api";
import { e2eEnv } from "./env";
import { expectRefused } from "./refusal";
import { newWatchedContext } from "./storm-watch-fixture";
import type { BrowserErrorCollector } from "./test";

/** Sends a direct auth POST with the web origin Better Auth expects. */
export const postAuth = async (
  api: APIRequestContext,
  path: string,
  data: Record<string, unknown>,
) => {
  const response = await api.post(`${E2E_API_ORIGIN}/api/auth/${path}`, {
    data,
    headers: { origin: new URL(e2eEnv.webOrigin).origin },
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  const answer = { status: response.status(), body: await response.text() };
  await response.dispose();
  return answer;
};

type OpenBrowserOfOptions = {
  /** `null` for somebody who has not signed in yet. */
  api: APIRequestContext | null;
  browser: Browser;
  browserErrors: BrowserErrorCollector;
  /** Names the device in the person's list; the journeys' own when left out. */
  userAgent?: string;
};

/** A browser of its own for one person, on the desktop the journeys' own page
 *  has: what a screen offers must not follow the machine that runs the test. */
export const openBrowserOf = async ({
  api,
  browser,
  browserErrors,
  userAgent = devices["Desktop Chrome"].userAgent,
}: OpenBrowserOfOptions) => {
  const context = await newWatchedContext(browser, {
    baseURL: e2eEnv.webOrigin,
    userAgent,
    storageState:
      api === null ? { cookies: [], origins: [] } : await api.storageState(),
  });
  const detachErrors: (() => void)[] = [];
  const openTab = async () => {
    const tab = await context.newPage();
    detachErrors.push(browserErrors.trackPage(tab));
    return tab;
  };
  return {
    context,
    openTab,
    page: await openTab(),
    close: async () => {
      for (const detach of detachErrors) {
        detach();
      }
      await context.close();
    },
  };
};

type JsonBody = { data?: Record<string, unknown>; multipart?: never };

/** A form with a file, sent in place of `data`. */
type FormBody = {
  data?: never;
  multipart: Record<
    string,
    string | { name: string; mimeType: string; buffer: Buffer }
  >;
};

export type ApiCall = {
  method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
  path: string;
} & (JsonBody | FormBody);

/** The status and body of a call, whether it is refused or not. */
export const apiAnswer = async (
  api: APIRequestContext,
  { method, path, data, multipart }: ApiCall,
) => {
  const send = async () =>
    await api.fetch(`${E2E_API_ORIGIN}/v1${path}`, {
      method,
      timeout: API_REQUEST_TIMEOUT_MS,
      ...(data === undefined ? {} : { data }),
      ...(multipart === undefined ? {} : { multipart }),
    });
  const response =
    method === "GET" ? await withStaleSocketRetry(send) : await send();
  const answer = { status: response.status(), body: await response.text() };
  await response.dispose();
  return answer;
};

type ExpectUnknownOptions<Ids extends Record<string, string>> = {
  api: APIRequestContext;
  /** The ids of records the person may not know about. */
  hidden: Ids;
  /** Ids of the same shape that name nothing. */
  missing: Ids;
  /** 401 for somebody without an organization, else 404. */
  status: 401 | 404;
  calls: (ids: Ids) => readonly ApiCall[];
};

/**
 * Each call about a hidden record is refused with the very answer a record
 * that never existed gets, so the refusal cannot tell the two apart.
 */
export const expectUnknown = async <Ids extends Record<string, string>>({
  api,
  hidden,
  missing,
  status,
  calls,
}: ExpectUnknownOptions<Ids>) => {
  const withoutIds = (text: string, ids: Ids) => {
    let rest = text;
    for (const [name, id] of Object.entries(ids)) {
      rest = rest.replaceAll(id, () => name);
    }
    return rest;
  };
  const missingCalls = calls(missing);
  for (const [index, call] of calls(hidden).entries()) {
    const missingCall = missingCalls[index];
    if (missingCall === undefined) {
      throw new Error("Both sets of ids must make the same calls");
    }
    const label = `${call.method} ${withoutIds(call.path, hidden)}`;
    const answer = await apiAnswer(api, call);
    const control = await apiAnswer(api, missingCall);
    expectRefused({ call: label, answer, status });
    expectRefused({ call: `${label} of nothing`, answer: control, status });
    expect(withoutIds(answer.body, hidden), label).toBe(
      withoutIds(control.body, missing),
    );
  }
};
