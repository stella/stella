import type { Page } from "@playwright/test";

import { discoverSsoResponseSchema } from "@stll/api-contract/sso";

import { getStorageKey } from "../../src/consts";
import { apiJson, contractJson, respond } from "../helpers/route-mock";
import { newWatchedPage } from "../helpers/storm-watch-fixture";
import { expect, test } from "../helpers/test";

// Both sign-in columns hang from one line: the tagline's headline and every
// step's heading start on it, pending and loaded, and no step scrolls the page.
const TOLERANCE_PX = 2;
const LOCALE = "cs";
const PROVIDER_ID = "anchor-geometry-provider";
const EMAIL = "anchor.geometry@example.test";

test.use({ storageState: { cookies: [], origins: [] } });

const mockSignIn = async (page: Page) => {
  await page.addInitScript(
    ({ key, lang }) => {
      localStorage.setItem(
        key,
        JSON.stringify({ state: { lang }, version: 0 }),
      );
    },
    { key: getStorageKey("i18n"), lang: LOCALE },
  );
  await page.route(
    "**/v1/auth/capabilities",
    async (route) =>
      await respond(
        route,
        apiJson("v1/auth/capabilities", "get", {
          emailOtp: true,
          localPassword: true,
          reviewPasswordSignIn: false,
          bootstrap: false,
          transactionalEmail: true,
          social: { google: true, microsoft: true, apple: false },
        }),
      ),
  );
  await page.route(
    "**/v1/auth/sso/discover",
    async (route) =>
      await respond(
        route,
        contractJson(discoverSsoResponseSchema, {
          providers: [
            {
              providerId: PROVIDER_ID,
              displayName: null,
              protocol: "saml",
              brand: "microsoft",
              organizationName: "Harbrook & Partners",
              organizationLogo: null,
            },
          ],
        }),
      ),
  );
};

const tops = async (page: Page) => {
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  const headline = page.locator("h1").filter({ visible: true }).first();
  const heading = page
    .locator("[data-auth-heading]")
    .filter({ visible: true })
    .first();
  await expect(headline).toBeVisible();
  await expect(heading).toBeVisible();
  const top = async (locator: typeof headline) =>
    await locator.evaluate((element) => element.getBoundingClientRect().top);
  return {
    headline: await top(headline),
    heading: await top(heading),
    scrolls: await page.evaluate(
      () => document.documentElement.scrollHeight > window.innerHeight,
    ),
  };
};

const expectOnTheLine = (measured: Awaited<ReturnType<typeof tops>>) => {
  expect(Math.abs(measured.heading - measured.headline)).toBeLessThanOrEqual(
    TOLERANCE_PX,
  );
  expect(measured.scrolls).toBe(false);
};

const steps = [
  { name: "start", href: "/auth" },
  { name: "organization link", href: `/auth?sso=${PROVIDER_ID}` },
  {
    name: "code",
    href: `/auth/otp?${new URLSearchParams({ email: EMAIL, redirectTo: "/" })}`,
  },
] as const;

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 720 },
]) {
  test.describe(`at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    for (const step of steps) {
      test(`the ${step.name} step's heading starts on the headline's line, pending and loaded`, async ({
        baseURL,
        browser,
        page,
      }) => {
        if (baseURL === undefined) {
          throw new TypeError("Auth geometry needs the web base URL");
        }
        const cold = await newWatchedPage(browser, {
          baseURL,
          javaScriptEnabled: false,
          locale: LOCALE,
          viewport,
        });
        try {
          await cold.goto(step.href);
          expectOnTheLine(await tops(cold));
        } finally {
          await cold.close();
        }

        await mockSignIn(page);
        await page.goto(step.href, { waitUntil: "domcontentloaded" });
        await expect(page.locator("html")).toHaveAttribute("lang", LOCALE);
        await expect(
          page.locator("input, button").filter({ visible: true }).first(),
        ).toBeVisible();
        expectOnTheLine(await tops(page));
      });
    }

    test("the single sign-on and password steps keep the heading on the line", async ({
      page,
    }) => {
      await mockSignIn(page);
      await page.goto("/auth", { waitUntil: "domcontentloaded" });
      await expect(page.locator("html")).toHaveAttribute("lang", LOCALE);
      const start = await tops(page);

      await page.getByRole("button", { name: /SSO/u }).click();
      await expect(page.getByRole("textbox")).toHaveCount(1);
      const ssoStep = await tops(page);
      expectOnTheLine(ssoStep);
      expect(Math.abs(ssoStep.heading - start.heading)).toBeLessThanOrEqual(
        TOLERANCE_PX,
      );

      await page.goto(
        `/auth/otp?${new URLSearchParams({ email: EMAIL, redirectTo: "/" })}`,
        { waitUntil: "domcontentloaded" },
      );
      await expect(page.locator("html")).toHaveAttribute("lang", LOCALE);
      await page.locator("button", { hasText: /hesl/iu }).last().click();
      await expect(page.locator('input[type="password"]')).toBeVisible();
      expectOnTheLine(await tops(page));
    });
  });
}
