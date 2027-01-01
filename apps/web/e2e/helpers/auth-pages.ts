import {
  type APIRequestContext,
  expect,
  type Page,
  request as playwrightRequest,
} from "@playwright/test";
import * as v from "valibot";

import { LIVE_REFRESH_INTERVAL_MS } from "@/lib/workspaces/live-refresh-interval";

import {
  API_REQUEST_TIMEOUT_MS,
  E2E_API_ORIGIN,
  withStaleSocketRetry,
} from "./api";
import { e2eEnv } from "./env";
import { watchApiActivity } from "./network";
import { signInWithEmailOtp } from "./sign-in";
import { deleteTemporaryUser } from "./temporary-organization";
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
  await expect(codeInput(page)).toBeVisible(ready);
  await codeInput(page).fill(await readMailedCode(page.request, email));
};

type SignOutOnScreenOptions = {
  email: string;
  /** The page the person signs out on; the one that is open by default. */
  from?: string;
  page: Page;
};

/**
 * Opens `from` and chooses to sign out in the account menu. A live change
 * refreshes its lists up to one interval later: once the page has been quiet
 * for longer, no read is still due that the ended session would refuse.
 */
export const chooseSignOut = async ({
  email,
  from,
  page,
}: SignOutOnScreenOptions) => {
  const account = page
    .locator('[data-slot="sidebar"]')
    .first()
    .getByRole("button")
    .filter({ hasText: email });
  const activity = watchApiActivity(page);
  try {
    if (from !== undefined) {
      await page.goto(from, { waitUntil: "load" });
    }
    await expect(account).toBeVisible(ready);
    expect(
      await activity.waitForQuiet({
        idleMs: LIVE_REFRESH_INTERVAL_MS + 500,
        minimumObservationMs: 0,
        timeoutMs: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      }),
      "the page goes quiet before the sign-out",
    ).toBe("idle");
  } finally {
    activity.detach();
  }
  await account.click(ready);
  await page
    .getByRole("menuitem", { name: "Sign out", exact: true })
    .click(ready);
};

/** Signs out as in `chooseSignOut` and waits for the sign-in page. */
export const signOutOnScreen = async (options: SignOutOnScreenOptions) => {
  await chooseSignOut(options);
  await expect(
    options.page.getByRole("textbox", { name: "Email", exact: true }),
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
