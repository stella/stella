import type { Page } from "@playwright/test";

import { PRESENTATION_PREFS_COOKIE } from "../../src/lib/account/presentation-prefs/preferences";
import { E2E_API_ORIGIN } from "./api";
import { endSession } from "./end-session";
import { signInWithEmailOtp } from "./sign-in";
import { expect } from "./test";

/** A cold server compiles the route on its first visit. */
const SCREEN_LOAD_TIMEOUT_MS = 45_000;

type SignInAsNewAccountOptions = {
  baseURL: string;
  email: string;
  locale: "ar" | "de" | "en";
};

/** Starts a session of its own for `email`, reading in `locale`. */
export const signInAsNewAccount = async (
  page: Page,
  { baseURL, email, locale }: SignInAsNewAccountOptions,
) => {
  await endSession(page);
  await signInWithEmailOtp(page.request, email);
  await page.context().addCookies([
    {
      name: PRESENTATION_PREFS_COOKIE,
      url: baseURL,
      value: encodeURIComponent(JSON.stringify({ visitorLocale: locale })),
    },
  ]);
  const profile = await page.request.post(
    `${E2E_API_ORIGIN}/api/auth/update-user`,
    { data: { locale }, headers: { origin: new URL(baseURL).origin } },
  );
  expect(profile.ok(), await profile.text()).toBe(true);
};

/** Opens a setup screen. Its loading view draws the same words; the screen
 *  has come once its action has. */
export const openSetupScreen = async (page: Page, path: string) => {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await page
    .locator("[data-step-action=primary]")
    .waitFor({ timeout: SCREEN_LOAD_TIMEOUT_MS });
};
