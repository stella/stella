import type { Browser } from "@playwright/test";
import * as v from "valibot";

import { assertSsrDocument } from "@stll/ssr-testkit";
import { matterChromeStyle } from "@stll/ui/matter-colors";

import { E2E_API_ORIGIN } from "../helpers/api";
import { findChromeDividerProblems } from "../helpers/chrome-divider";
import { installContentSecurityPolicyCollector } from "../helpers/content-security-policy";
import { apiJson, respond } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS,
} from "../helpers/wait-budgets";

const PUBLIC_SSR_TIMEOUT_MS = 45_000;
const identityValue = v.pipe(v.string(), v.nonEmpty());
const sessionSchema = v.object({
  user: v.object({
    id: identityValue,
    name: identityValue,
    email: identityValue,
  }),
  session: v.object({ activeOrganizationId: identityValue }),
});
const organizationSchema = v.object({
  id: identityValue,
  name: identityValue,
});

// Renders a server document on its own, with every request refused, so only
// React's inline stream scripts run: they reveal each streamed Suspense
// segment in place, and the app never hydrates. Client-only parts (e.g. the
// install button) legitimately differ by session and are absent here, so
// the text compared is exactly what the server sent.
async function renderServerDocument(browser: Browser, html: string) {
  const isolated = await newWatchedContext(browser);
  try {
    await isolated.route("**/*", async (route) => {
      await route.abort();
    });
    const page = await isolated.newPage();
    await page.setContent(html, { waitUntil: "domcontentloaded" });
    await expect(page.locator('[id^="S:"], template[id^="B:"]')).toHaveCount(0);
    await expect(page.getByRole("main")).toHaveCount(1);
    const pageContent = page.locator('[data-slot="workspace-shell-content"]');
    const [content] = v.parse(
      v.tuple([identityValue]),
      await pageContent.allInnerTexts(),
    );
    return content;
  } finally {
    await isolated.close();
  }
}

test("public tools render the same document content for both session states", async ({
  browser,
  context,
}) => {
  const session = await context.request.get(
    `${E2E_API_ORIGIN}/api/auth/get-session`,
  );
  expect(session.ok()).toBe(true);
  const { user, session: activeSession } = v.parse(
    sessionSchema,
    await session.json(),
  );
  const organizationResponse = await context.request.get(
    `${E2E_API_ORIGIN}/api/auth/organization/get-full-organization`,
    { params: { organizationId: activeSession.activeOrganizationId } },
  );
  expect(organizationResponse.ok()).toBe(true);
  const organization = v.parse(
    organizationSchema,
    await organizationResponse.json(),
  );
  expect(organization.id).toBe(activeSession.activeOrganizationId);
  const identity = {
    userId: user.id,
    userName: user.name,
    userEmail: user.email,
    organizationId: organization.id,
    organizationName: organization.name,
  };

  for (const path of [
    "/knowledge/tools/catalogue",
    "/knowledge/tools/contract-review-anthropic",
  ]) {
    const signedIn = await context.request.get(path, {
      timeout: PUBLIC_SSR_TIMEOUT_MS,
    });
    const signedInHtml = await signedIn.text();
    for (const [field, value] of Object.entries(identity)) {
      expect(signedInHtml, `${path}: ${field}`).not.toContain(value);
    }
    assertSsrDocument({
      contentType: signedIn.headers()["content-type"] ?? null,
      html: signedInHtml,
      requiredContent: ["<main", "Contract Review"],
      status: signedIn.status(),
    });
    const cookies = await context.cookies();
    expect(cookies.length).toBeGreaterThan(0);
    await context.clearCookies();
    const anonymousSession = await context.request.get(
      `${E2E_API_ORIGIN}/api/auth/get-session`,
    );
    expect(anonymousSession.ok()).toBe(true);
    expect(await anonymousSession.json()).toBeNull();
    const anonymous = await context.request.get(path, {
      timeout: PUBLIC_SSR_TIMEOUT_MS,
    });
    const anonymousHtml = await anonymous.text();
    assertSsrDocument({
      contentType: anonymous.headers()["content-type"] ?? null,
      html: anonymousHtml,
      requiredContent: ["<main", "Contract Review"],
      status: anonymous.status(),
    });
    await context.addCookies(cookies);
    expect(await renderServerDocument(browser, anonymousHtml), path).toBe(
      await renderServerDocument(browser, signedInHtml),
    );
    expect(signedIn.headers()["cache-control"]).toBe("private, no-store");
    expect(anonymous.headers()["cache-control"]).toBe("private, no-store");
    expect(signedIn.headers()["x-robots-tag"]).toBe(
      anonymous.headers()["x-robots-tag"],
    );
  }
});

test("public tools catalogue returns SSR content for anonymous visitors", async ({
  context,
  page,
}) => {
  await context.clearCookies();

  const response = await page.goto("/knowledge/tools/catalogue", {
    timeout: PUBLIC_SSR_TIMEOUT_MS,
    waitUntil: "commit",
  });

  assertSsrDocument({
    contentType: response?.headers()["content-type"] ?? null,
    html: (await response?.text()) ?? "",
    requiredContent: [
      "<main",
      'href="/knowledge/tools/contract-review-anthropic"',
    ],
    status: response?.status() ?? 0,
  });
});

test("anonymous visitors can search and browse by jurisdiction", async ({
  context,
  page,
}) => {
  const policy = await installContentSecurityPolicyCollector(page);
  await context.clearCookies();
  const pageErrors: string[] = [];
  const hydrationErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    const text = message.text();
    if (message.type() === "error" && /hydrated|hydration/iu.test(text)) {
      hydrationErrors.push(text);
    }
  });
  await page.goto("/knowledge/tools/catalogue", {
    timeout: PUBLIC_SSR_TIMEOUT_MS,
    waitUntil: "domcontentloaded",
  });

  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  // The public shell's top bar owns the divider under its breadcrumb too.
  expect(await findChromeDividerProblems(page)).toEqual([]);

  const companiesHouse = page.getByRole("link", { name: /Companies House/u });
  const contractReview = page.getByRole("link", { name: /Contract Review/u });
  await expect(companiesHouse).toBeVisible();
  await expect(contractReview).toBeVisible();

  const search = page.getByRole("searchbox", {
    name: "Search skills and tools",
  });
  // The route is SSR'd, so its controls can be visible just before React has
  // attached event handlers. Retry the first interaction until hydration has
  // accepted it rather than treating the static markup as client-ready.
  await expect(async () => {
    await search.fill("");
    await search.fill("Companies House");
    await expect(contractReview).toHaveCount(0, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
    });
  }).toPass({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS });

  // Resolve canonical chrome values through CSS without mirroring each palette.
  // Pass plain entries across Playwright's serialization boundary so its
  // recursive argument type does not expand React's entire CSSProperties.
  const chromeProperties = Object.entries(matterChromeStyle(null)).map(
    ([name, value]) => {
      if (typeof value !== "string") {
        throw new TypeError("Chrome fixture values must be strings");
      }
      return { name, value };
    },
  );
  expect(chromeProperties.length).toBeGreaterThan(0);
  const chromeValues = await page
    .locator('[data-slot="workspace-shell"]')
    .filter({ has: search })
    .evaluate((shell, properties) => {
      const probe = document.createElement("span");
      probe.hidden = true;
      for (const { name, value } of properties) {
        probe.style.setProperty(name, value);
      }
      shell.append(probe);
      const rootStyle = getComputedStyle(document.documentElement);
      const shellStyle = getComputedStyle(shell);
      const probeStyle = getComputedStyle(probe);
      const values = properties.map(({ name }) => ({
        name,
        rootValue: rootStyle.getPropertyValue(name).trim(),
        shellValue: shellStyle.getPropertyValue(name).trim(),
        expectedValue: probeStyle.getPropertyValue(name).trim(),
      }));
      probe.remove();
      return values;
    }, chromeProperties);
  for (const { name, rootValue, shellValue, expectedValue } of chromeValues) {
    expect(expectedValue, name).not.toBe("");
    expect(rootValue, name).toBe("");
    expect(shellValue, name).toBe(expectedValue);
  }

  await expect(companiesHouse).toBeVisible();

  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(contractReview).toBeVisible();
  await page.getByRole("button", { name: "Jurisdiction", exact: true }).click();
  await page.getByRole("button", { name: "CZ", exact: true }).click();
  // A tool of another country leaves; one for any country stays.
  await expect(companiesHouse).toHaveCount(0);
  await expect(contractReview).toBeVisible();
  await policy.assertClean();
  // The chosen filter stays; its popup must not cover the list.
  await page.keyboard.press("Escape");
  await contractReview.click();
  await expect(page).toHaveURL(
    /\/knowledge\/tools\/contract-review-anthropic$/u,
  );
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Contract Review",
      exact: true,
    }),
  ).toBeVisible();
  await policy.assertClean();
  expect(pageErrors).toEqual([]);
  expect(hydrationErrors).toEqual([]);
});

test("an empty template catalogue gives visitors a way back to the library", async ({
  context,
  page,
}) => {
  await context.clearCookies();
  await page.route(
    ({ pathname }) => pathname.endsWith("/v1/public/knowledge/template-packs"),
    async (route) => {
      await respond(
        route,
        apiJson("v1/public/knowledge/template-packs", "get", { items: [] }),
      );
    },
  );
  await page.goto("/knowledge/templates/catalogue", { waitUntil: "commit" });
  const message = page
    .getByRole("paragraph")
    .filter({ hasText: "No templates yet" });
  await expect(message).toBeVisible();
  await message.getByRole("link", { name: "Library" }).click();
  await expect(page).toHaveURL(/\/knowledge\/?$/u);
});
