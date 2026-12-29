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
const ORGANIZATION = "Harbrook & Partners";
const EMAIL = "anchor.geometry@example.test";
const HEADLINE = "[data-auth-headline]";
const AUTH_HEADING = "[data-auth-heading]";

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
          requestFields: [],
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
              organizationName: ORGANIZATION,
              organizationLogo: null,
            },
          ],
        }),
      ),
  );
};

const readAnchors = async (page: Page, mode: "static" | "interactive") =>
  await page.evaluate(
    async ({ headlineSelector, headingSelector, mode: documentMode }) => {
      const visibleAnchor = (selector: string) =>
        [...document.querySelectorAll(selector)].find(
          (element) =>
            element.checkVisibility({ visibilityProperty: true }) &&
            element.getClientRects().length > 0,
        );
      const read = () => {
        // Resolve both live nodes inside the same browser task. React can
        // replace a visible pending heading between separate driver calls.
        const headline = visibleAnchor(headlineSelector);
        const heading = visibleAnchor(headingSelector);
        if (headline === undefined || heading === undefined) {
          return null;
        }
        const tops = {
          headline: headline.getBoundingClientRect().top,
          heading: heading.getBoundingClientRect().top,
          scrollHeight: document.documentElement.scrollHeight,
          viewportHeight: window.innerHeight,
        };
        return document.fonts.status === "loaded"
          ? { headline, heading, tops }
          : null;
      };
      await document.fonts.ready;
      const first = read();
      if (first === null) {
        return null;
      }
      if (documentMode === "interactive") {
        // JavaScript-disabled documents cannot drive animation-frame callbacks.
        const nextFrame = async () => {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => resolve());
          });
          return read();
        };
        const matches = (current: ReturnType<typeof read>) =>
          current !== null &&
          current.headline === first.headline &&
          current.heading === first.heading &&
          JSON.stringify(current.tops) === JSON.stringify(first.tops);
        if (!matches(await nextFrame()) || !matches(await nextFrame())) {
          return null;
        }
      }
      return first.tops;
    },
    { headlineSelector: HEADLINE, headingSelector: AUTH_HEADING, mode },
  );

const tops = async (
  page: Page,
  mode: "static" | "interactive" = "interactive",
) => {
  const sample: { value: Awaited<ReturnType<typeof readAnchors>> } = {
    value: null,
  };
  await expect
    .poll(
      async () => {
        sample.value = await readAnchors(page, mode);
        return sample.value;
      },
      { message: "Expected both auth headings and the page height to settle" },
    )
    .not.toBeNull();
  if (sample.value === null) {
    throw new TypeError("Stable auth geometry returned no measurement");
  }
  return sample.value;
};

const expectOnTheLine = (measured: Awaited<ReturnType<typeof tops>>) => {
  expect(Math.abs(measured.heading - measured.headline)).toBeLessThanOrEqual(
    TOLERANCE_PX,
  );
  expect(measured.scrollHeight).toBeLessThanOrEqual(measured.viewportHeight);
};

const ssoEntry = (page: Page) => page.getByRole("button", { name: /SSO/u });

const steps = [
  { name: "start", href: "/auth", loaded: ssoEntry },
  {
    name: "organization link",
    href: `/auth?sso=${PROVIDER_ID}`,
    loaded: (page: Page) =>
      page.getByText(ORGANIZATION, { exact: false }).first(),
  },
  {
    name: "code",
    href: `/auth/otp?${new URLSearchParams({ email: EMAIL, redirectTo: "/" })}`,
    loaded: (page: Page) => page.locator("input[data-input-otp]"),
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
          expectOnTheLine(await tops(cold, "static"));
        } finally {
          await cold.close();
        }

        await mockSignIn(page);
        await page.goto(step.href, { waitUntil: "domcontentloaded" });
        await expect(page.locator("html")).toHaveAttribute("lang", LOCALE);
        await expect(step.loaded(page)).toBeVisible();
        expectOnTheLine(await tops(page));
      });
    }

    test("the single sign-on and password steps keep the heading on the line", async ({
      page,
    }) => {
      await mockSignIn(page);
      await page.goto("/auth", { waitUntil: "domcontentloaded" });
      await expect(page.locator("html")).toHaveAttribute("lang", LOCALE);
      const startSso = ssoEntry(page);
      await expect(startSso).toBeVisible();
      const start = await tops(page);
      expectOnTheLine(start);

      await startSso.click();
      await expect(
        page.getByRole("button", { name: "Všechny možnosti přihlášení" }),
      ).toBeVisible();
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
