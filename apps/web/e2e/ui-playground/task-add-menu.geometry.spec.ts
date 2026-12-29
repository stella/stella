import {
  expect,
  expectGeometry,
  stableBoundingBox,
  test,
} from "../helpers/stable-geometry";

for (const width of [390, 1440]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 } });
    test(`the full task title wraps in view and edit mode at ${width}px`, async ({
      page,
    }, testInfo) => {
      await page.goto("/dev?visual=task-add-menu", { waitUntil: "commit" });
      const panel = page.locator('[data-playground-section="task-add-menu"]');
      const heading = panel.locator('[data-slot="inspector-title"]');
      const rtl = testInfo.project.use.locale === "ar";
      await expect(heading).toHaveCSS("direction", rtl ? "rtl" : "ltr");
      await expect(heading).toContainText(rtl ? "مراجعة" : "Review");
      const original = (await heading.textContent()) ?? "";
      const facts = panel.locator('[data-slot="task-fact"]');
      const before = await stableBoundingBox(page, facts);
      const title = await stableBoundingBox(page, heading);
      expect(title.height).toBeGreaterThan(32);
      await heading.getByRole("button").click();
      const input = panel.getByRole("textbox");
      await expect(input).toHaveValue(original);
      await expect(input).toBeFocused();
      const initial = await stableBoundingBox(page, input);
      const inset = await input.evaluate((field) => {
        const style = getComputedStyle(field);
        return (
          Number.parseFloat(style.paddingLeft) +
          Number.parseFloat(style.paddingRight)
        );
      });
      expectGeometry(initial.width - inset, title.width, 1);
      expectGeometry(initial.height, title.height, 1);
      expectGeometry((await stableBoundingBox(page, facts)).y, before.y, 1);
      await input.fill(rtl ? "Review the lease" : "مراجعة عقد الإيجار");
      await expect(input).toHaveCSS("direction", rtl ? "ltr" : "rtl");
      await expect(input).toHaveCSS("text-align", rtl ? "right" : "left");
      const longer = `${original} ${original}`;
      await input.fill(longer);
      const expanded = await stableBoundingBox(page, input);
      expect(expanded.height).toBeGreaterThan(initial.height);
      expect(
        await input.evaluate(
          (field) =>
            field.scrollWidth <= field.clientWidth + 1 &&
            field.scrollHeight <= field.clientHeight + 1,
        ),
      ).toBe(true);
      await input.press("Enter");
      await expect(heading).toHaveText(longer);
      const saved = await stableBoundingBox(page, heading);
      expectGeometry(saved.height, expanded.height, 1);
      expect(
        await heading.evaluate(
          (field) =>
            field.scrollWidth <= field.clientWidth + 1 &&
            field.scrollHeight <= field.clientHeight + 1,
        ),
      ).toBe(true);
    });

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
