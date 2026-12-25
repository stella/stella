import type { Page } from "@playwright/test";

import { UNSUPPORTED_BROWSER_FLAG } from "../../scripts/browser-gate";
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import floor from "../../src/lib/browser-support/browser-floor.gen.json" with { type: "json" };
import {
  BOOT_STOPPED_GLOBAL,
  BOOTED_GLOBAL,
} from "../../src/lib/browser-support/browser-update";
import { expect, test } from "../helpers/test";

// A browser below the floor, played by this one without URL.parse, which
// the boot gate probes as a floor-raising API.
test.beforeEach(async ({ page }) => {
  await page.addInitScript({ content: "delete URL.parse;" });
});

const bootState = async (page: Page) =>
  await page.evaluate(
    ([stopped, booted, missing]) => ({
      stopped: Reflect.get(window, stopped) ?? null,
      booted: Reflect.get(window, booted) ?? null,
      missing: Reflect.get(window, missing) ?? null,
      moduleScripts: document.querySelectorAll('script[type="module"]').length,
    }),
    [BOOT_STOPPED_GLOBAL, BOOTED_GLOBAL, UNSUPPORTED_BROWSER_FLAG] as const,
  );

test("an app route shows the update page, paints it and runs none of the app", async ({
  page,
}) => {
  // The gate ends the document early, so wait for its page, not `load`.
  await page.goto("/workspaces", { waitUntil: "commit" });
  const update = page.locator('body[data-browser-gate="unsupported"] main');
  await expect(update.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(update).toContainText(en.browserUpdate.reason);
  await expect(
    update.getByRole("button", { name: en.browserUpdate.reload }),
  ).toBeVisible();
  expect(await bootState(page)).toEqual({
    stopped: true,
    booted: null,
    missing: ["URL.parse"],
    moduleScripts: 0,
  });
  // A screenshot needs a painted frame; a document stopped before its body
  // never paints in Chromium.
  expect(
    (await page.screenshot({ timeout: 15_000 })).byteLength,
  ).toBeGreaterThan(0);
});

test("a public page keeps its content under the banner and starts no app", async ({
  page,
}) => {
  // The page is parsed by then; the banner, not `load`, says the gate ran.
  await page.goto("/knowledge/tools/catalogue", {
    waitUntil: "domcontentloaded",
  });
  const banner = page.locator(
    '[data-browser-gate="unsupported"][role="status"]',
  );
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(`Chrome ${floor.app.chrome}+`);
  // The server-rendered page stays below it.
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(
    page.getByRole("searchbox").or(page.getByRole("textbox")).first(),
  ).toBeVisible();
  expect(await bootState(page)).toMatchObject({
    stopped: true,
    booted: null,
    missing: ["URL.parse"],
  });
});
