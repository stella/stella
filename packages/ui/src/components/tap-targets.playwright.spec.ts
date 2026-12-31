import { expect, test } from "@playwright/test";

import { TOUCH_TARGET_REACH_PX } from "../lib/touch-target";
import { expectDisjointTapTargets } from "../testing/tap-targets";

// Under a coarse pointer each control's touch area reaches past its box. In a
// row of controls 4px apart that reach must never cover a neighbour's face,
// so a tap on any control's edge reaches that control, in either direction of
// writing and at a phone's narrowest widths.

test.use({ hasTouch: true, isMobile: true });

test("a small icon button's touch area reaches past its box on every side", async ({
  page,
}) => {
  await page.goto("/src/components/fixtures/tap-targets.fixture.html");
  const reach = await page
    .getByRole("toolbar", { name: "Icon row" })
    .getByRole("button", { name: "Filter" })
    .evaluate((button) => {
      const { top, right, bottom, left } = getComputedStyle(button, "::after");
      return { top, right, bottom, left };
    });
  const side = `-${String(TOUCH_TARGET_REACH_PX)}px`;
  expect(reach).toEqual({ top: side, right: side, bottom: side, left: side });
});

for (const width of [375, 390]) {
  for (const dir of ["ltr", "rtl"] as const) {
    test(`dense rows keep each control's taps at ${String(width)}px in ${dir}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 740 });
      await page.goto(
        `/src/components/fixtures/tap-targets.fixture.html?dir=${dir}`,
      );
      await expect(
        page.getByRole("toolbar", { name: "Field row" }),
      ).toBeVisible();
      expect(
        await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
      ).toBe(true);
      for (const row of ["Icon row", "Mixed row", "Split row", "Field row"]) {
        await expectDisjointTapTargets(
          page.getByRole("toolbar", { name: row }),
          `${row}, ${String(width)}px, ${dir}`,
        );
      }
    });

    test(`full-width rows leave nothing to scroll sideways at ${String(width)}px in ${dir}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 740 });
      await page.goto(
        `/src/components/fixtures/tap-targets.fixture.html?dir=${dir}`,
      );
      const rows = page.getByRole("region", { name: "Rows" });
      await expect(
        rows.getByRole("button", { name: "Open the row" }),
      ).toBeVisible();
      const { content, box } = await rows
        .locator('[data-slot="scroll-area-viewport"]')
        .evaluate((viewport) => ({
          content: viewport.scrollWidth,
          box: viewport.clientWidth,
        }));
      expect(content).toBe(box);
    });
  }
}
