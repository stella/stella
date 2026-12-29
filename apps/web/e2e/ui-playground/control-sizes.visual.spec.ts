import { expect } from "@playwright/test";

import { test } from "../helpers/storm-watch-fixture";

const CONTROL_SIZES_SECTION = "control-sizes";
const NEW_PICTURE_HINT =
  "Wanted change or new browser image: take control-sizes-actual.png from this job's ui-playground-failures artifact as the reference and keep the limits (apps/web/e2e/ui-playground/README.md)";

test("keeps the shared control-size matrix stable", async ({
  page,
}, testInfo) => {
  const { colorScheme, locale } = testInfo.project.use;
  // No stored preferences: they carry a language of their own, which would win
  // over the project's.
  await page.goto("/dev?visual=control-sizes", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator(
    `[data-playground-section="${CONTROL_SIZES_SECTION}"]`,
  );

  await expect(section).toBeVisible();
  await expect(section).toHaveCSS("direction", locale === "ar" ? "rtl" : "ltr");
  await expect(page.locator("html.dark")).toHaveCount(
    colorScheme === "dark" ? 1 : 0,
  );
  await page.evaluate(async () => await document.fonts.ready);
  // The browser image draws this page the same to the pixel on every run. One
  // control's outline a step darker is about 550 pixels, which the default
  // colour tolerance does not count at all.
  await expect(section, NEW_PICTURE_HINT).toHaveScreenshot(
    "control-sizes.png",
    {
      animations: "disabled",
      caret: "hide",
      maxDiffPixels: 20,
      scale: "css",
      threshold: 0.05,
    },
  );
});
