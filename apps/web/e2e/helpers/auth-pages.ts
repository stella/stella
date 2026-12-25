import {
  type APIRequestContext,
  expect,
  type Page,
  request as playwrightRequest,
} from "@playwright/test";
import * as v from "valibot";

import {
  API_REQUEST_TIMEOUT_MS,
  E2E_API_ORIGIN,
  withStaleSocketRetry,
} from "./api";
import { e2eEnv } from "./env";
import { signInWithEmailOtp } from "./sign-in";
import { deleteTemporaryUser } from "./temporary-organization";
import type { BrowserErrorCollector } from "./test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const mailedCode = v.object({ otp: v.string() });

/** The code last mailed to `email`, as the development mirror keeps it. */
export const readMailedCode = async (api: APIRequestContext, email: string) => {
  const response = await withStaleSocketRetry(
    async () =>
      await api.get(`${E2E_API_ORIGIN}/dev-public/last-otp`, {
        params: { email },
        timeout: API_REQUEST_TIMEOUT_MS,
      }),
  );
  expect(response.ok(), await response.text()).toBe(true);
  return v.parse(mailedCode, await response.json()).otp;
};

/** The one-time code input. Each page names it after the code it wants. */
export const codeInput = (page: Page) =>
  page.locator('input[autocomplete="one-time-code"]');

/** Asks for a code on the sign-in page `page` shows. */
export const requestCode = async (page: Page, email: string) => {
  await page.getByRole("textbox", { name: "Email", exact: true }).fill(email);
  await page
    .getByRole("button", { name: "Continue", exact: true })
    .click(ready);
  await expect(codeInput(page)).toBeVisible(ready);
};

/** Types the mailed code. The page goes on by itself after the last digit. */
export const enterMailedCode = async (page: Page, email: string) => {
  await codeInput(page).fill(await readMailedCode(page.request, email));
};

type SignOutOnScreenOptions = {
  browserErrors: BrowserErrorCollector;
  email: string;
  page: Page;
};

/** Signs out from the account menu and waits for the sign-in page. */
export const signOutOnScreen = async ({
  browserErrors,
  email,
  page,
}: SignOutOnScreenOptions) => {
  browserErrors.tolerate({
    pattern: /status of 401 \(Unauthorized\) \([^)]*\/v1\/signals\/count\)/u,
    reason:
      "The sidebar refreshes its inbox count on its own clock. A refresh that leaves as the session ends is refused, as it should be.",
    removedBy: "A page that starts no reads while its session ends",
  });
  await page
    .locator('[data-slot="sidebar"]')
    .first()
    .getByRole("button")
    .filter({ hasText: email })
    .click(ready);
  await page
    .getByRole("menuitem", { name: "Sign out", exact: true })
    .click(ready);
  await expect(
    page.getByRole("textbox", { name: "Email", exact: true }),
  ).toBeVisible(ready);
};

/** Deletes an account a test made on screen, signing in to it once more. */
export const deleteAccountOf = async (email: string) => {
  const api = await playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { origin: new URL(e2eEnv.webOrigin).origin },
  });
  try {
    await signInWithEmailOtp(api, email);
    await deleteTemporaryUser(api, email);
  } finally {
    await api.dispose();
  }
};
