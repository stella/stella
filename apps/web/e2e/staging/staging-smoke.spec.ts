import { expect, type Page } from "@playwright/test";
import * as v from "valibot";

import { setFixedBrowserTime } from "@stll/ui/browser-clock";

import { RECOVERABLE_ERROR_ECHO_TAG } from "../../src/lib/analytics/recoverable-error-event";
import {
  appShellNavigationLink,
  ROUTE_ERROR_HEADING,
} from "../helpers/app-shell";
import { installContentSecurityPolicyCollector } from "../helpers/content-security-policy";
import {
  globalSearchDialog,
  openGlobalSearchDatePicker,
} from "../helpers/global-search";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import { installRecoverableErrorEcho } from "../helpers/recoverable-error-echo";
import { contractJson, respond } from "../helpers/route-mock";
import { STAGING_CHECKS } from "../helpers/staging-state";
import { test } from "../helpers/storm-watch-fixture";

const MACOS_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
const DIRECT_API_ORIGIN = new URL(
  process.env["E2E_API_URL"] ?? "https://api-staging.stll.app",
).origin;

// The smoke user mirrors the production default state: org owner,
// no usage entitlement row, no AI provider config. Regressions that
// only appear in that state must fail here, not in front of a user.

// The AI provider dialog may legitimately cover the composer. Keep every
// staging chat smoke on one readiness contract so new assertions cannot drift.
const chatReadySurface = (page: Page) => {
  const composer = page.getByRole("textbox", {
    name: /type your question/iu,
  });
  const aiKeyGate = page
    .getByRole("heading", { name: "Connect AI provider" })
    .first();
  return composer.or(aiKeyGate);
};

const HYDRATION_LOCALE = "cs";

const browserSessionSchema = v.looseObject({
  user: v.looseObject({ locale: v.nullish(v.string()) }),
});

/**
 * The client follows a signed-in user's profile locale over the browser's
 * presentation cookie. Answer this page's session reads with the real session,
 * preferring `locale`, so the locale applies to this browser alone.
 */
const preferLocaleInBrowserSession = async (page: Page, locale: string) => {
  await page.route(
    (url) => url.pathname === "/api/auth/get-session",
    async (route) => {
      const response = await route.fetch();
      const session = v.parse(browserSessionSchema, await response.json());
      await respond(
        route,
        contractJson(browserSessionSchema, {
          ...session,
          user: { ...session.user, locale },
        }),
        { response },
      );
    },
  );
};

// Surface browser-side failures in the test output: a client render
// crash otherwise shows up only as an opaque locator timeout, hiding
// the actual exception behind a blank page.
test.beforeEach(({ page }) => {
  page.on("pageerror", (error) => {
    // Emptiness, not absence, is how an error reports "no stack" here, so
    // a nullish fallback would log the empty string instead of the error.
    console.log(`[pageerror] ${error.stack || String(error)}`);
  });
  page.on("requestfailed", (request) => {
    const failure = request.failure()?.errorText ?? "unknown failure";
    console.log(
      `[requestfailed] ${request.method()} ${request.url()}: ${failure}`,
    );
  });
});

test("deployed app serves the authenticated shell", async ({ page }) => {
  const policy = await installContentSecurityPolicyCollector(page);
  await page.goto("/", { waitUntil: "commit" });
  await expect(appShellNavigationLink(page, "/chat")).toBeVisible();
  await expect(page).not.toHaveURL(/\/auth(?:\/|$)/u);
  await policy.assertClean();
});

test("chat thread page renders for an entitlement-less owner", async ({
  page,
}) => {
  const policy = await installContentSecurityPolicyCollector(page);
  await page.goto("/chat/new", { waitUntil: "commit" });
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/u);

  // The route error boundary replaces the thread UI wholesale; its
  // title is the canonical signature of a client-side render crash.
  await expect(page.getByText(ROUTE_ERROR_HEADING)).toBeHidden();

  await expect(chatReadySurface(page)).toBeVisible();
  await policy.assertClean();
});

test("authenticated chat navigation stays same-origin and has no API preflights", async ({
  page,
}) => {
  const policy = await installContentSecurityPolicyCollector(page);
  const apiRequests: string[] = [];
  const optionsRequests: string[] = [];
  const directApiRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) {
      apiRequests.push(request.url());
    }
    if (url.origin === DIRECT_API_ORIGIN) {
      directApiRequests.push(request.url());
    }
    if (
      request.method() === "OPTIONS" &&
      (url.pathname.startsWith("/api/") || url.origin === DIRECT_API_ORIGIN)
    ) {
      optionsRequests.push(request.url());
    }
  });

  await page.goto("/chat", { waitUntil: "commit" });
  await expect(chatReadySurface(page)).toBeVisible();
  expect(apiRequests.length).toBeGreaterThan(0);
  const pageOrigin = new URL(page.url()).origin;
  expect(apiRequests.every((url) => new URL(url).origin === pageOrigin)).toBe(
    true,
  );
  expect(directApiRequests).toEqual([]);
  expect(optionsRequests).toEqual([]);
  await policy.assertClean();
});

test.describe("public hydration", () => {
  // The public shell is rendered on Linux and hydrated on the user's platform.
  // Emulating macOS catches ambient platform reads that Linux-only CI misses.
  test.use({
    locale: "pt-PT",
    timezoneId: "America/Los_Angeles",
    userAgent: MACOS_USER_AGENT,
  });

  test(
    "server-rendered public law decisions stay stable after hydration",
    { tag: STAGING_CHECKS["public-law-hydration"].tag },
    async ({ baseURL, page }) => {
      const policy = await installContentSecurityPolicyCollector(page);
      const fixedBrowserDate = new Date();
      fixedBrowserDate.setUTCHours(2, 0, 0, 0);
      const expectedToday = new Date(fixedBrowserDate.getTime() - 86_400_000)
        .toISOString()
        .slice(0, 10);
      await setFixedBrowserTime(page, fixedBrowserDate);

      if (baseURL === undefined) {
        throw new Error("Staging hydration smoke requires a base URL");
      }
      // Exercise a non-default server-rendered locale and collapsed sidebar.
      await setPresentationPrefs({
        context: page.context(),
        url: baseURL,
        patch: {
          sidebarOpen: false,
          theme: "light",
          visitorLocale: HYDRATION_LOCALE,
        },
      });
      // Every staging spec signs in as the one smoke principal, so its profile
      // is shared state: the browser alone reads this user as preferring the
      // locale, and the account itself is never written.
      await preferLocaleInBrowserSession(page, HYDRATION_LOCALE);

      // Hydration mismatches end in the error boundary: React's recovered
      // error (#418) reaches the page as the tagged echo of the root's
      // recoverable-error event, a router invariant as a pageerror. Collect
      // both explicitly so the failure names the real exception instead of
      // a timeout.
      await installRecoverableErrorEcho(page);
      const pageErrors: string[] = [];
      const hydrationConsoleErrors: string[] = [];
      const failedAssets: string[] = [];
      page.on("pageerror", (error) => {
        pageErrors.push(error.message);
      });
      page.on("console", (message) => {
        const text = message.text();
        const normalizedText = text.toLowerCase();
        if (
          message.type() === "error" &&
          (text.startsWith(`[${RECOVERABLE_ERROR_ECHO_TAG}]`) ||
            normalizedText.includes("hydrated") ||
            normalizedText.includes("hydration"))
        ) {
          hydrationConsoleErrors.push(text);
        }
      });
      page.on("response", (response) => {
        if (response.status() >= 400 && response.url().includes("/assets/")) {
          failedAssets.push(response.url());
        }
      });

      await page.goto("/law", { waitUntil: "commit" });
      // A decision link, not a list link: the nav, the top bar and the browse
      // links all point at `/law/cases` (no trailing slash), so only a
      // decision's own path matches `/cases/`.
      const firstDecision = page.locator('a[href*="/cases/"]').first();

      await expect(firstDecision).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", "cs");
      await openGlobalSearchDatePicker(page);
      await expect(
        page.locator('[role="gridcell"][aria-current="date"]'),
      ).toHaveAttribute("data-date", expectedToday);
      await page.keyboard.press("Escape");
      const customRangeChoice = page.getByRole("checkbox", {
        name: /custom range|vlastní rozsah/iu,
      });
      await expect(customRangeChoice).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(customRangeChoice).toBeHidden();
      await expect(globalSearchDialog(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(globalSearchDialog(page)).toBeHidden();
      await policy.assertClean();
      await firstDecision.click();
      await expect(page).toHaveURL(/\/law\/[a-z]{2,3}\/cases\//u);
      await expect(page.locator("article").first()).toBeVisible();
      await policy.assertClean();

      // Force a full server-rendered load of the decision page: client-side
      // navigation alone would never exercise the hydration path that broke.
      await page.reload({ waitUntil: "commit" });

      await expect(page.locator("article").first()).toBeVisible();
      // Imported judgments are self-contained articles and may carry their own h1.
      // Assert the app-owned page title without constraining source-document markup.
      const decisionTitle = page.locator('h1[data-slot="decision-title"]');
      await expect(decisionTitle).toHaveCount(1);
      await expect(decisionTitle).toHaveText(/\S/u);
      const routeErrorTitle = page.locator("#route-error-title");
      const inspector = page.locator('[data-slot="inspector-dock"]');
      await expect(routeErrorTitle).toHaveCount(0);
      // Decision routes seed their inspector tabs without opening the pane.
      // Open it as a reader would so the lazy pane content is exercised too.
      await expect(inspector).toHaveAttribute("data-state", "collapsed");
      // The smoke user has no AI provider, so the decision's chat composer
      // opens the modal connect-provider dialog, which hides the rail from the
      // accessibility tree until it is dismissed.
      const aiKeyDialog = page.getByRole("dialog").filter({
        has: page.getByRole("heading", {
          name: /^(?:connect ai provider|připojit poskytovatele ai)$/iu,
        }),
      });
      await expect(aiKeyDialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(aiKeyDialog).toBeHidden();
      await inspector
        .getByRole("button", { name: /^(?:show pane|zobrazit panel)$/iu })
        .click();
      await expect(inspector).toHaveAttribute("data-state", "expanded");
      await expect(
        page.locator('[data-slot="sidebar"]').first(),
      ).toHaveAttribute("data-state", "collapsed");
      await expect(page.locator("html")).not.toHaveClass(/\bdark\b/u);

      // Authentication resolution and the lazy inspector graph settle after the
      // decision body appears. Keep observing long enough to catch a delayed
      // remount, stale-chunk retry, or cross-tab store reconciliation.
      await page.waitForTimeout(5000);
      await expect(routeErrorTitle).toHaveCount(0);
      await expect(inspector).toHaveAttribute("data-state", "expanded");
      expect(pageErrors).toEqual([]);
      expect(hydrationConsoleErrors).toEqual([]);
      expect(failedAssets).toEqual([]);
      await policy.assertClean();
    },
  );
});
