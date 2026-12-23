import type { Page } from "@playwright/test";
import { panic } from "better-result";

import {
  LONG_TREES,
  nestedRow,
  rootDropStrip,
  ROWS,
  treeRow,
} from "../helpers/long-trees";
import { stableBoundingBox } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

// A low page, so either tree has to scroll.
test.use({ viewport: { height: 480, width: 1280 } });

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const LAST_ROW = ROWS.at(-1) ?? panic("The tree has no rows");

const rowPlaces = async (page: Page) =>
  await page.locator('[draggable="true"]').evaluateAll((rows) =>
    rows.map((row) => {
      const { height, left, top, width } = row.getBoundingClientRect();
      return { height, left, top, width, text: row.textContent };
    }),
  );

/** Presses the nested row and moves far enough for its drag to start. */
const startDrag = async (page: Page) => {
  const row = nestedRow(page);
  await expect(row).toBeVisible(ready);
  await row.scrollIntoViewIfNeeded();
  await expect(rootDropStrip(page)).toBeHidden();
  const { height, width, x, y } = await stableBoundingBox(page, row);
  const before = await rowPlaces(page);
  const at = { x: x + width / 4, y: y + height / 2 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 10, at.y + 2, { steps: 5 });
  await expect(rootDropStrip(page)).toBeVisible();
  expect(await rowPlaces(page), "no row moves when a drag starts").toEqual(
    before,
  );
  await expect(rootDropStrip(page)).toBeInViewport({ ratio: 1 });
  return at.x;
};

const dropAt = async (page: Page, x: number, y: number) => {
  await page.mouse.move(x, y, { steps: 20 });
  await page.mouse.move(x + 2, y);
  await page.mouse.up();
  await expect(rootDropStrip(page)).toBeHidden();
};

/** The lowest folder that shows in full above the strip. */
const lastFolderInView = async (page: Page) => {
  const strip = await stableBoundingBox(page, rootDropStrip(page));
  for (const name of ROWS.toReversed()) {
    const row = treeRow(page, name);
    // The Files view draws only the rows near the visible ones.
    const box = (await row.count()) > 0 ? await row.boundingBox() : null;
    if (box !== null && box.y + box.height <= strip.y) {
      return { name, y: box.y + box.height / 2 };
    }
  }
  return panic("No folder is in view");
};

const middleOfStrip = async (page: Page) => {
  const { height, y } = await stableBoundingBox(page, rootDropStrip(page));
  return y + height / 2;
};

for (const { make, name } of LONG_TREES) {
  test(`a drag in ${name} moves no row, reaches the last one and scrolls`, async ({
    page,
    request,
  }) => {
    const tree = await make(page, request);
    try {
      await tree.open();

      const x = await startDrag(page);
      const target = await lastFolderInView(page);
      await dropAt(page, x, target.y);
      await expect
        .poll(tree.parentOfNested, {
          ...ready,
          message: "the last folder in view takes the row",
        })
        .toBe(target.name);

      const left = await startDrag(page);
      const edge = (await stableBoundingBox(page, rootDropStrip(page))).y - 8;
      const last = treeRow(page, LAST_ROW);
      let nudge = 0;
      await expect
        .poll(
          async () => {
            nudge = 1 - nudge;
            await page.mouse.move(left + nudge, edge);
            const box =
              (await last.count()) > 0 ? await last.boundingBox() : null;
            return box !== null && box.y + box.height <= edge + 8;
          },
          {
            ...ready,
            message: "holding a row at the bottom edge scrolls to the last one",
          },
        )
        .toBe(true);
      await dropAt(page, left, await middleOfStrip(page));
      await expect
        .poll(tree.parentOfNested, {
          ...ready,
          message: "the strip takes the row out of its folder",
        })
        .toBeNull();
    } finally {
      await tree.remove();
    }
  });
}
