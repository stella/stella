import { expect, test } from "@playwright/test";

import { expectDisjointTapTargets } from "../testing/tap-targets";

// Under a coarse pointer each control's touch area reaches past its box. In a
// row of controls 4px apart that reach must never cover a neighbour's face,
// so a tap on any control's edge reaches that control, in either direction of
// writing and at a phone's narrowest widths.

test.use({ hasTouch: true, isMobile: true });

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
  }
}
