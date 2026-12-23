import { LONG_TREES, nestedRow, rootDropStrip } from "../helpers/long-trees";
import { stableBoundingBox } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

test.use({ viewport: { height: 720, width: 1280 } });

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

for (const { make, name } of LONG_TREES) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`pictures of a drag in ${name}, ${colorScheme}`, async ({
      page,
      request,
    }, testInfo) => {
      const file = name.includes("skill") ? "skill-files" : "files-view";
      const picture = async (moment: string) => {
        await page.screenshot({
          path: testInfo.outputPath(`${file}-${colorScheme}-${moment}.png`),
        });
      };
      await page.emulateMedia({ colorScheme });
      const tree = await make(page, request);
      try {
        await tree.open();
        const row = nestedRow(page);
        await expect(row).toBeVisible(ready);
        await row.scrollIntoViewIfNeeded();
        await picture("before");
        const { height, width, x, y } = await stableBoundingBox(page, row);
        await page.mouse.move(x + width / 4, y + height / 2);
        await page.mouse.down();
        await page.mouse.move(x + width / 4 + 10, y + height / 2 + 2, {
          steps: 5,
        });
        await expect(rootDropStrip(page)).toBeVisible();
        await picture("dragging");
        const strip = await stableBoundingBox(page, rootDropStrip(page));
        await page.mouse.move(x + width / 4, strip.y + strip.height / 2, {
          steps: 20,
        });
        await picture("over-the-strip");
        await page.mouse.up();
      } finally {
        await tree.remove();
      }
    });
  }
}
