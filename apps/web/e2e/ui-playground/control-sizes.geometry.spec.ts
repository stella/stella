import { CONTROL_SIZES } from "@stll/ui/control-size";

import {
  expect,
  ROW_VIEWPORTS,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";

const EPSILON_PX = 0.5;

for (const viewport of ROW_VIEWPORTS) {
  test.describe(`at ${String(viewport.width)}px`, () => {
    test.use({ viewport });
    test("single-line fields of the same size have matching outer heights", async ({
      page,
    }) => {
      await page.goto("/dev?visual=control-sizes", {
        waitUntil: "domcontentloaded",
      });
      const section = page.locator('[data-playground-section="control-sizes"]');
      await expect(section).toBeVisible();
      await waitForStableGeometry(page, section);
      for (const size of CONTROL_SIZES) {
        const row = section.locator(`[data-control-size="${size}"]`);
        const controls = row.locator(
          '[data-slot="input-control"], [data-slot="select-trigger"]',
        );
        // Input and ComboboxInput have the same outer field wrapper.
        await expect(controls).toHaveCount(3);
        const heights = await controls.evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().height),
        );
        expect(Math.min(...heights)).toBeGreaterThan(0);
        expect(
          Math.max(...heights) - Math.min(...heights),
          `${size} at ${String(viewport.width)}px: ${heights.join(", ")}`,
        ).toBeLessThanOrEqual(EPSILON_PX);
      }
    });
  });
}
