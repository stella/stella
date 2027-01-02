import { expect, test } from "@playwright/test";

import snapshot from "../src/data/community-stats.json" with { type: "json" };
import { localeCodes } from "../src/i18n/config";

test("community counts are in the page before any script runs", async ({
  browser,
}) => {
  const page = await browser.newPage({
    javaScriptEnabled: false,
  });
  try {
    await page.goto(new URL("/", test.info().project.use.baseURL).href, {
      waitUntil: "domcontentloaded",
    });
    const stats = page.locator("#community .metrics > *");
    await expect(stats).toHaveCount(3);
    await expect(stats.first().locator("strong")).toHaveText(
      String(localeCodes.length),
    );
    const downloads = stats.nth(1);
    await expect(downloads).toHaveAttribute(
      "href",
      "https://www.npmjs.com/org/stll",
    );
    expect(await downloads.getAttribute("title")).toContain(
      snapshot.downloads.toLocaleString("en"),
    );
    await expect(stats.last().locator("strong")).toHaveText(
      `${Math.floor(snapshot.decisions / 1_000_000)}M+`,
    );
    await expect(downloads.locator("span")).toHaveText(
      new Date(snapshot.start).toLocaleDateString("en", {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }),
    );
  } finally {
    await page.close();
  }
});

for (const [path, width] of [
  ["/", 1440],
  ["/ar/", 390],
] as const) {
  test(`community portraits select their map labels on ${path}`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    await page.goto(path, { waitUntil: "domcontentloaded" });
    const section = page.locator("#community");
    const portraits = section.locator("button");
    await expect(portraits.first()).toHaveAttribute("aria-description", /.+/u);
    await portraits.first().focus();
    for (const portrait of await portraits.all()) {
      await expect(portrait).toHaveAttribute("aria-pressed", "true");
      expect(await section.locator(".label").textContent()).toBe(
        await portrait.getAttribute("aria-label"),
      );
      expect(
        await section.locator(".world path.active").getAttribute("data-region"),
      ).toBe(await portrait.getAttribute("data-country"));
      await page.keyboard.press(path === "/ar/" ? "ArrowLeft" : "ArrowRight");
    }
    await expect(portraits.first()).toBeFocused();
    expect(await section.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(
      true,
    );
  });
}
