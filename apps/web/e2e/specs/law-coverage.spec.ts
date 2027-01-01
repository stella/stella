import type { Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type * as v from "valibot";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";

import type { envWebClientSchema } from "../../src/env-schema";
import { respond, staticBody } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";

const fixtureEnv = {
  VITE_API_URL: "http://coverage.test",
  VITE_DOCUMENTS_BUCKET: "documents",
  VITE_DOCUMENTS_ENDPOINT: "https://objects.coverage.test",
} satisfies v.InferInput<v.ObjectSchema<typeof envWebClientSchema, undefined>>;

// The narrow-screen switcher is the design system's Select: open it, then
// pick the country by the name the (hidden) desktop link shows in this locale.
const pickCountry = async (page: Page, anchor: string) => {
  const name = await page.locator(`nav a[href$="#${anchor}"]`).textContent();
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: name ?? anchor, exact: true }).click();
};

const cache = path.resolve(import.meta.dirname, "../../.cache");
mkdirSync(cache, { recursive: true });
const directory = mkdtempSync(path.join(cache, "law-coverage-"));
let bundle = "";
let styles = "";
test.use({ storageState: { cookies: [], origins: [] } });
test.beforeAll(() => {
  const output = path.join(directory, "fixture.js");
  execFileSync(
    "bun",
    [
      "build",
      path.resolve(
        import.meta.dirname,
        "../../tests/fixtures/law-coverage.fixture.tsx",
      ),
      "--target=browser",
      "--minify",
      "--external=@tanstack/react-start/server",
      "--external=@tanstack/react-start",
      "--external=*.server",
      `--define=import.meta.env=${JSON.stringify({
        ...fixtureEnv,
        DEV: false,
      })}`,
      '--define=process.env.NODE_ENV="production"',
      "--outfile",
      output,
    ],
    { maxBuffer: 2 ** 30, stdio: "pipe" },
  );
  bundle = readFileSync(output, "utf-8");
  styles = execFileSync("bun", ["run", "css:fixture"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    encoding: "utf-8",
    maxBuffer: 2 ** 30,
    stdio: "pipe",
  });
});
test.afterAll(() => rmSync(directory, { recursive: true, force: true }));
test.beforeEach(async ({ page }) => {
  await page.route("**/law/coverage*", async (route) =>
    respond(
      route,
      staticBody({
        contentType: "text/html",
        body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/coverage-fixture.css"></head><body><script type="importmap">{"imports":{"@tanstack/react-start":"/start-boundary.js","@tanstack/react-start/server":"/server-boundary.js","@/":"/server-modules/"}}</script><script type="module" src="/coverage-fixture.js"></script></body></html>',
      }),
    ),
  );
  await page.route("**/coverage-fixture.css", async (route) =>
    respond(route, staticBody({ contentType: "text/css", body: styles })),
  );
  await page.route("**/server-boundary.js", async (route) =>
    respond(
      route,
      staticBody({
        contentType: "text/javascript",
        body: "export const getRequestHost = () => location.host; export const getRequest = () => { throw new Error('Server requests are unavailable in this fixture'); }; export const getRequestHeader = () => undefined; export const getCookie = () => undefined; export const setCookie = () => { throw new Error('Server cookie writes are unavailable in this fixture'); };",
      }),
    ),
  );
  // The app's own `*.server` modules stay out of a browser bundle too.
  await page.route("**/server-modules/**", async (route) =>
    respond(
      route,
      staticBody({
        contentType: "text/javascript",
        body: "const unavailable = () => { throw new Error('Server modules are unavailable in this fixture'); }; export { unavailable as getRequestI18nStore, unavailable as initializeRequestI18n, unavailable as noteSharedRenderAnswer, unavailable as pageReaderHeadersOf };",
      }),
    ),
  );
  // Without the Start compiler, server functions keep their server-only
  // construction; the fixture runs the browser halves the compiler would keep.
  await page.route("**/start-boundary.js", async (route) =>
    respond(
      route,
      staticBody({
        contentType: "text/javascript",
        body: "export const createIsomorphicFn = () => { let client = () => undefined; const run = (...args) => client(...args); run.server = () => run; run.client = (half) => { client = half; return run; }; return run; }; export const createClientOnlyFn = (fn) => fn; export const createServerOnlyFn = () => () => { throw new Error('Server-only functions are unavailable in this fixture'); }; export const createServerFn = () => { const call = async () => { throw new Error('Server functions are unavailable in this fixture'); }; call.validator = () => call; call.inputValidator = () => call; call.middleware = () => call; call.handler = () => call; return call; };",
      }),
    ),
  );
  await page.route("**/coverage-fixture.js", async (route) =>
    respond(
      route,
      staticBody({ contentType: "text/javascript", body: bundle }),
    ),
  );
});

for (const { locale, label } of [
  { locale: "en", label: /Updates failing since.*2026/u },
  { locale: "cs", label: /Aktualizace selhávají od.*2026/u },
  { locale: "ar", label: /التحديثات تفشل منذ/u },
]) {
  test(`dated source status stays inside its column (${locale})`, async ({
    page,
  }) => {
    await page.goto(`/law/coverage?locale=${locale}&dated-status#country-cze`, {
      waitUntil: "domcontentloaded",
    });
    const source = page
      .locator("#country-cze")
      .getByRole("rowheader", { name: /Ústavní soud/u });
    const status = source.getByText(label);
    const dot = source.locator('[data-slot="review-status-dot"]');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(status).toBeVisible();
      await expect(dot).toBeVisible();
      const bounds = await source.evaluate((cell) => {
        const { left, right } = cell.getBoundingClientRect();
        return { left, right };
      });
      const lines = await status.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return Array.from(range.getClientRects(), ({ left, right }) => ({
          left,
          right,
        }));
      });
      expect(lines.length).toBeGreaterThan(0);
      if (width === 390) {
        // The source spans both numeric columns. Short status labels fit on one line.
        const row = await source.locator("..").boundingBox();
        expect(row).not.toBeNull();
        if (row !== null) {
          expect(bounds.right - bounds.left).toBeCloseTo(row.width, 0);
        }
      }
      const dotBounds = await dot.boundingBox();
      expect(dotBounds).not.toBeNull();
      if (dotBounds !== null) {
        expect(dotBounds.x).toBeGreaterThanOrEqual(bounds.left);
        expect(dotBounds.x + dotBounds.width).toBeLessThanOrEqual(bounds.right);
      }
      for (const line of lines) {
        expect(line.left).toBeGreaterThanOrEqual(bounds.left);
        expect(line.right).toBeLessThanOrEqual(bounds.right);
      }
    }
  });
}

for (const locale of ["en", "ar"]) {
  test(`country disclosures and anchors work with the keyboard (${locale})`, async ({
    page,
  }) => {
    await page.goto(`/law/coverage?locale=${locale}#country-svk`, {
      waitUntil: "domcontentloaded",
    });
    const country = page.locator("#country-cze");
    const toggle = country.locator("header button");
    const table = country.getByRole("table");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await toggle.focus();
    await page.keyboard.press("Space");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(table).toBeHidden();
    await page.keyboard.press("Enter");
    await expect(table).toBeVisible();
    await page.keyboard.press("Space");
    const link = page.locator('nav a[href$="#country-cze"]');
    await link.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#country-cze$/u);
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(table).toBeVisible();
    const completenessLabel = locale === "en" ? "Completeness" : "الاكتمال";
    // The open card reads as part of the header, which changes the header's
    // name, so the button is found without it from here on.
    await expect(
      country
        .getByRole("columnheader", { name: completenessLabel, exact: true })
        .getByRole("button", { name: completenessLabel, exact: true }),
    ).toBeVisible();
    const help = country.getByRole("button", {
      name: completenessLabel,
      exact: true,
    });
    await help.focus();
    await expect(help).toHaveAttribute("aria-expanded", "false");
    const explanation = page.getByRole("dialog", {
      name: completenessLabel,
      exact: true,
    });
    for (const key of ["Enter", "Space"]) {
      await page.keyboard.press(key);
      await expect(help).toHaveAttribute("aria-expanded", "true");
      await expect(explanation).toBeVisible();
      await expect(explanation).toHaveAccessibleDescription(
        locale === "en" ? /publisher’s own count/u : /الجهة الناشرة/u,
      );
      await page.keyboard.press("Escape");
      await expect(explanation).toBeHidden();
      await expect(help).toBeFocused();
    }
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    const switcher = page.getByRole("combobox");
    await expect(switcher).toBeVisible();
    await toggle.focus();
    await page.keyboard.press("Space");
    await pickCountry(page, "country-svk");
    await expect(page).toHaveURL(/#country-svk$/u);
    await pickCountry(page, "country-cze");
    await expect(page).toHaveURL(/#country-cze$/u);
    await expect(table).toBeVisible();
    expect(
      await country
        .locator('[data-slot="table-container"]')
        .evaluateAll((nodes) =>
          nodes.every((node) => node.scrollWidth <= node.clientWidth),
        ),
    ).toBe(true);
    const navigationBottom = await page
      .locator("nav")
      .evaluate((node) => node.getBoundingClientRect().bottom);
    const countryTop = await country.evaluate(
      (node) => node.getBoundingClientRect().top,
    );
    expect(countryTop).toBeGreaterThanOrEqual(navigationBottom);
    expect(
      await page
        .locator("main")
        .evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
  });
}

for (const locale of ["en", "ar"]) {
  for (const width of [640, 768, 390]) {
    test(`country anchors clear the navigation at ${width}px (${locale})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/law/coverage?locale=${locale}#country-cze`, {
        waitUntil: "domcontentloaded",
      });
      const navigation = page.getByRole("navigation");
      // The fixture lists every declared jurisdiction, so each gets an anchor.
      await expect(navigation.locator("a")).toHaveCount(
        CASE_LAW_JURISDICTIONS.length,
      );
      const country = page.locator("#country-cze");
      const heading = country.getByRole("heading", { level: 2 });
      const expectHeadingBelowNavigation = async () => {
        await expect
          .poll(async () => {
            const navigationBottom = await navigation.evaluate(
              (node) => node.getBoundingClientRect().bottom,
            );
            const headingTop = await heading.evaluate(
              (node) => node.getBoundingClientRect().top,
            );
            return headingTop - navigationBottom;
          })
          .toBeGreaterThanOrEqual(0);
      };
      await expectHeadingBelowNavigation();
      // Font size changes the mounted navigation’s height too.
      await page.locator("html").evaluate((node) => {
        node.style.fontSize = "24px";
      });
      if (width < 640) {
        await pickCountry(page, "country-svk");
        await pickCountry(page, "country-cze");
      } else {
        await navigation.locator('a[href$="#country-svk"]').click();
        await navigation.locator('a[href$="#country-cze"]').click();
      }
      await expect(page).toHaveURL(/#country-cze$/u);
      await expectHeadingBelowNavigation();
    });
  }
}
