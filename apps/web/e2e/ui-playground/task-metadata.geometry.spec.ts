import {
  expect,
  expectGeometry,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";

for (const width of [320, 390, 1280]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test("each label starts level with its field, even above a hint", async ({
      page,
    }) => {
      await page.goto("/dev?visual=task-metadata", { waitUntil: "commit" });
      const panel = page.locator('[data-playground-section="task-metadata"]');
      await expect(panel).toBeVisible();
      await waitForStableGeometry(page, panel);
      const rows = await panel
        .locator(":scope > div > div")
        .evaluateAll((items) =>
          items.map((item) => {
            const label = item.firstElementChild;
            const value = item.lastElementChild;
            const control = value?.querySelector(
              'input:not([type="hidden"]),button',
            );
            if (!label || !value || !control) {
              throw new Error("Missing metadata label or field");
            }
            const line = Number.parseFloat(getComputedStyle(label).lineHeight);
            const box = label.getBoundingClientRect();
            const field = control.getBoundingClientRect();
            return {
              firstLine: box.top + line / 2,
              middle: field.top + field.height / 2,
              wraps: box.height > line + 1,
              hasHint: value.clientHeight > field.height + 8,
            };
          }),
        );
      expect(rows).toHaveLength(7);
      expect(rows.some((row) => row.hasHint)).toBe(true);
      if (width === 320) {
        expect(rows.some((row) => row.wraps)).toBe(true);
      }
      for (const row of rows) {
        expectGeometry(row.firstLine, row.middle, 1);
      }
    });
  });
}
