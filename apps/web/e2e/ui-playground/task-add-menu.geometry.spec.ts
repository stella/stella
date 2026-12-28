import {
  expect,
  expectGeometry,
  stableBoundingBox,
  test,
} from "../helpers/stable-geometry";

for (const width of [390, 1440]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 } });
    test(`the task Add menu opens below its button on the facts edge at ${width}px`, async ({
      page,
    }, testInfo) => {
      await page.goto("/dev?visual=task-add-menu", { waitUntil: "commit" });
      const panel = page.locator('[data-playground-section="task-add-menu"]');
      const triggers = panel.locator('[data-slot="menu-trigger"]');
      await expect(triggers).toHaveCount(2);
      for (const trigger of await triggers.all()) {
        const rtl = testInfo.project.use.locale === "ar";
        await expect(trigger).toHaveCSS("direction", rtl ? "rtl" : "ltr");
        const start = ({ x, width: size }: { x: number; width: number }) =>
          rtl ? x + size : x;
        const label = await stableBoundingBox(
          page,
          panel.locator('[data-slot="task-fact"] span').first(),
        );
        const plus = await stableBoundingBox(page, trigger.locator("svg"));
        expectGeometry(start(plus), start(label), 1);
        await trigger.click();
        const menu = page.getByRole("menu");
        await expect(menu.getByRole("menuitem")).toHaveCount(2);
        const button = await stableBoundingBox(page, trigger);
        const popup = await stableBoundingBox(page, menu);
        expectGeometry(start(popup), start(button), 1);
        expectGeometry(popup.y, button.y + button.height + 4, 1);
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
      }
    });
  });
}
