import type { Locator, Page, Route } from "@playwright/test";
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

const areaHeight = async (page: Page, listArea: Locator) =>
  (await stableBoundingBox(page, listArea)).height;

/** Presses the nested row and moves far enough for its drag to start. */
const startDrag = async (page: Page, listArea: Locator) => {
  const row = nestedRow(page);
  await expect(row).toBeVisible(ready);
  await row.scrollIntoViewIfNeeded();
  await expect(rootDropStrip(page)).toBeHidden();
  const heightBefore = await areaHeight(page, listArea);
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
  expect(
    await areaHeight(page, listArea),
    "the list area keeps its height while dragging",
  ).toBe(heightBefore);
  await expect(rootDropStrip(page)).toBeInViewport({ ratio: 1 });
  return { heightBefore, x: at.x };
};

const dropAt = async ({
  heightBefore,
  listArea,
  page,
  x,
  y,
}: {
  heightBefore: number;
  listArea: Locator;
  page: Page;
  x: number;
  y: number;
}) => {
  await page.mouse.move(x, y, { steps: 20 });
  await page.mouse.move(x + 2, y);
  await page.mouse.up();
  await expect(rootDropStrip(page)).toBeHidden();
  expect(
    await areaHeight(page, listArea),
    "the list area keeps its height after dropping",
  ).toBe(heightBefore);
};

/** The lowest folder that shows in full inside the list area, clear of the drop strip. */
const lastFolderInView = async (page: Page, listArea: Locator) => {
  const area = await stableBoundingBox(page, listArea);
  const strip = await stableBoundingBox(page, rootDropStrip(page));
  const areaBottom = area.y + area.height;
  for (const name of ROWS.toReversed()) {
    const row = treeRow(page, name);
    // The Files view draws only the rows near the visible ones.
    const box = (await row.count()) > 0 ? await row.boundingBox() : null;
    const clearOfStrip =
      box !== null &&
      (box.y + box.height <= strip.y || box.y >= strip.y + strip.height);
    if (
      box !== null &&
      clearOfStrip &&
      box.y >= area.y &&
      box.y + box.height <= areaBottom
    ) {
      return { name, y: box.y + box.height / 2 };
    }
  }
  return panic("No folder is in view");
};

const middleOfStrip = async (page: Page) => {
  const { height, y } = await stableBoundingBox(page, rootDropStrip(page));
  return y + height / 2;
};

const assertRenameKeepsHeight = async ({
  heightBefore,
  listArea,
  page,
  renameUrl,
}: {
  heightBefore: number;
  listArea: Locator;
  page: Page;
  renameUrl: string;
}) => {
  const reached = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const continued = Promise.withResolvers<undefined>();
  let intercepted = false;
  const holdRename = async (route: Route) => {
    intercepted = true;
    reached.resolve(undefined);
    await release.promise;
    await route.continue();
    continued.resolve(undefined);
  };
  await page.route(renameUrl, holdRename, { times: 1 });
  try {
    const row = nestedRow(page);
    await expect(row).toBeVisible(ready);
    await row.scrollIntoViewIfNeeded();
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename" }).click();
    const input = page.locator("input:focus");
    await expect(input).toBeVisible(ready);
    await input.fill("renamed.md");
    await input.press("Enter");
    await reached.promise;
    expect(
      await areaHeight(page, listArea),
      "the list area keeps its height while a rename is running",
    ).toBe(heightBefore);
  } finally {
    release.resolve(undefined);
    if (intercepted) {
      await continued.promise;
    } else {
      await page.unroute(renameUrl, holdRename);
    }
  }
  await expect(treeRow(page, "renamed.md")).toBeVisible(ready);
  expect(
    await areaHeight(page, listArea),
    "the list area keeps its height after a rename",
  ).toBe(heightBefore);
};

for (const { make, name } of LONG_TREES) {
  test(`a drag in ${name} moves no row, reaches the last one and scrolls`, async ({
    page,
    request,
  }) => {
    const tree = await make(page, request);
    try {
      await tree.open();
      const listArea = tree.listArea();

      const first = await startDrag(page, listArea);
      const target = await lastFolderInView(page, listArea);
      await dropAt({
        heightBefore: first.heightBefore,
        listArea,
        page,
        x: first.x,
        y: target.y,
      });
      await expect
        .poll(tree.parentOfNested, {
          ...ready,
          message: "the last folder in view takes the row",
        })
        .toBe(target.name);

      const second = await startDrag(page, listArea);
      const area = await stableBoundingBox(page, listArea);
      const edge = area.y + area.height - 8;
      const last = treeRow(page, LAST_ROW);
      let nudge = 0;
      await expect
        .poll(
          async () => {
            nudge = 1 - nudge;
            await page.mouse.move(second.x + nudge, edge);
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
      await dropAt({
        heightBefore: second.heightBefore,
        listArea,
        page,
        x: second.x,
        y: await middleOfStrip(page),
      });
      await expect
        .poll(tree.parentOfNested, {
          ...ready,
          message: "the strip takes the row out of its folder",
        })
        .toBeNull();

      await assertRenameKeepsHeight({
        heightBefore: first.heightBefore,
        listArea,
        page,
        renameUrl: tree.renameUrl,
      });
    } finally {
      await tree.remove();
    }
  });
}
