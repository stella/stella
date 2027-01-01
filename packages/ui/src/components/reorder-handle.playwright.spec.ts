import { expect, test } from "@playwright/test";

const path = "/src/components/fixtures/reorder-handle.fixture.html";

for (const touch of [false, true]) {
  test.describe(`reorder rows with touch=${String(touch)}`, () => {
    test.use({
      hasTouch: touch,
      isMobile: touch,
      viewport: { width: 640, height: 600 },
    });
    test("@webkit the grip keeps its place and follows the row's input", async ({
      browserName,
      page,
    }) => {
      await page.goto(path);
      const handle = page.getByRole("button", { name: "Move Payment" });
      const name = page.getByRole("button", { name: "Payment", exact: true });
      const second = page.getByRole("button", { name: "Move Delivery" });
      await expect(handle).toHaveCSS("opacity", touch ? "1" : "0");
      if (touch) {
        await handle.tap();
        await expect(
          page.getByRole("menuitem", { name: "Move down" }),
        ).toBeVisible();
        return;
      }
      const rect = await name.boundingBox();
      await name.hover();
      await expect(handle).toHaveCSS("opacity", "1");
      await expect(second).toHaveCSS("opacity", "0");
      expect(await name.boundingBox()).toEqual(rect);
      await page.mouse.move(0, 0);
      await expect(handle).toHaveCSS("opacity", "0");
      // Option-Tab includes buttons with macOS WebKit's default focus settings.
      const next =
        browserName === "webkit" && process.platform === "darwin"
          ? "Alt+Tab"
          : "Tab";
      await page.keyboard.press(next);
      await expect(handle).toBeFocused();
      await expect(handle).toHaveCSS("opacity", "1");
      await page.keyboard.press(next);
      await expect(name).toBeFocused();
      await expect(handle).toHaveCSS("opacity", "1");
      await page.keyboard.press(next);
      await expect(handle).toHaveCSS("opacity", "0");
      await handle.hover();
      await page.mouse.down();
      await page.mouse.move(550, 110);
      await expect(handle).toHaveCSS("opacity", "1");
      await page.mouse.up();
      await page.getByRole("button", { name: "Lock", exact: true }).click();
      await expect(handle).toBeDisabled();
      await expect(handle).not.toHaveCSS("opacity", "0");
    });
  });
}
