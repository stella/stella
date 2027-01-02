import { expect, test } from "@playwright/test";

for (const path of ["/", "/ar/"]) {
  test(`menu previews follow each destination on ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(path, { waitUntil: "domcontentloaded" });
    const menus = page.locator(".primary-menus details");
    await expect(menus).toHaveCount(3);
    for (const menu of await menus.all()) {
      const summary = menu.locator("summary");
      await summary.hover();
      await expect(menu).toHaveAttribute("open", "");
      await expect(page.locator(".primary-menus details[open]")).toHaveCount(1);
      const panel = menu.locator(".nav-mega");
      await expect(panel).toHaveCSS("width", "1280px");
      const links = menu.locator("[data-mega-trigger]");
      const active = menu.locator("[data-pane]:visible");
      await links.last().hover();
      await expect(active).toHaveJSProperty(
        "href",
        await links.last().evaluate((a: HTMLAnchorElement) => a.href),
      );
      for (const link of await links.all()) {
        await link.focus();
        await expect(active).toHaveJSProperty(
          "href",
          await link.evaluate((a: HTMLAnchorElement) => a.href),
        );
        await expect(active.locator("[data-scene]")).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(menu).not.toHaveAttribute("open", "");
      await expect(summary).toBeFocused();
    }
  });

  test(`mobile menu reveals links inline on ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(path, { waitUntil: "domcontentloaded" });
    const toggle = page.locator(".mobile-nav-trigger");
    await toggle.click();
    const menus = page.locator(".inline-menus details");
    await expect(menus).toHaveCount(3);
    for (const menu of await menus.all()) {
      await menu.locator("summary").click();
      await expect(menu.locator("a").first()).toBeVisible();
      await expect(page.locator(".inline-menus details[open]")).toHaveCount(1);
    }
    await page.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
  });
}
