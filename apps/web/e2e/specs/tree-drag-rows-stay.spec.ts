import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { apiDelete, apiGet, apiPost, apiPut } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { stableBoundingBox } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

// More rows than the page is high, so the bar has to come to the reader.
test.use({ viewport: { height: 480, width: 1280 } });

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const FOLDER = "a-folder";
const NESTED = "nested.md";
const OTHERS = Array.from(
  { length: 14 },
  (_unused, index) => `row-${String(index).padStart(2, "0")}.md`,
);

const nestedRow = (page: Page) =>
  page.locator('[draggable="true"]', { hasText: NESTED });

const rowPlaces = async (page: Page) =>
  await page.locator('[draggable="true"]').evaluateAll((rows) =>
    rows.map((row) => {
      const { height, left, top, width } = row.getBoundingClientRect();
      return { height, left, top, width, text: row.textContent };
    }),
  );

/** Drags the nested row to the root and compares every row on the way. */
const dragNestedRowToRoot = async (page: Page) => {
  const row = nestedRow(page);
  await expect(row).toBeVisible(ready);
  await row.scrollIntoViewIfNeeded();
  const bar = page.locator('[data-slot="file-tree-root-drop"]');
  await expect(bar).toBeHidden();
  const { height, width, x, y } = await stableBoundingBox(page, row);
  const before = await rowPlaces(page);
  expect(before.length).toBeGreaterThan(2);

  await page.mouse.move(x + width / 4, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 4 + 10, y + height / 2 + 2, { steps: 5 });
  await expect(bar).toBeVisible();
  expect(await rowPlaces(page), "no row moves when a drag starts").toEqual(
    before,
  );
  await expect(bar, "the bar is in view beside a long list").toBeInViewport({
    ratio: 1,
  });

  const target = await stableBoundingBox(page, bar);
  await page.mouse.move(
    target.x + target.width / 4,
    target.y + target.height / 2,
    { steps: 20 },
  );
  await page.mouse.move(
    target.x + target.width / 4 + 2,
    target.y + target.height / 2,
  );
  await page.mouse.up();
  await expect(bar).toBeHidden();
};

/** The last row can always be scrolled clear of the bar's place. */
const expectLastRowClear = async (page: Page) => {
  const bar = page.locator('[data-slot="file-tree-root-drop"]');
  await page.mouse.wheel(0, 5000);
  const last = page.locator('[draggable="true"]', {
    hasText: OTHERS.at(-1) ?? "",
  });
  await expect(last).toBeVisible();
  await expect
    .poll(async () => {
      const [barBox, rowBox] = await Promise.all([
        bar.boundingBox(),
        last.boundingBox(),
      ]);
      return barBox !== null && rowBox !== null
        ? rowBox.y + rowBox.height <= barBox.y + 0.5
        : null;
    })
    .toBe(true);
};

test("rows of the Files view stay in place during a drag", async ({
  page,
  request,
}, testInfo) => {
  const matter = await createTestWorkspace(request, "tree-drag");
  try {
    const create = async (name: string, parentId: string | null) =>
      await apiPut<{ entityId: string }>(request, `/entities/${matter.id}`, {
        kind: "folder",
        name,
        parentId,
      });
    const { entityId: folderId } = await create(FOLDER, null);
    const { entityId: nestedId } = await create(NESTED, folderId);
    for (const name of OTHERS) {
      await create(name, null);
    }
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Files");
    await dragNestedRowToRoot(page);
    await expect
      .poll(async () => {
        const { items } = await apiPost<
          ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
        >(request, `/entities/${matter.id}/filesystem-tree`, {});
        return items.find(({ entityId }) => entityId === nestedId)?.parentId;
      }, ready)
      .toBeNull();
    await expectLastRowClear(page);
  } finally {
    await deleteTestWorkspace(request, matter.id, {
      leave: { page, testInfo },
    });
  }
});

test("rows of a skill's files stay in place during a drag", async ({
  page,
  request,
}) => {
  const { id } = await apiPost<ApiOk<"v1/skills", "post">>(request, "/skills", {
    body: "Read it.",
    description: "Checks an agreement.",
    name: `Agreement review ${randomUUID().slice(0, 8)}`,
    scope: "private",
  });
  try {
    const read = async () =>
      await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
        request,
        `/skills/${id}?state=draft`,
      );
    let { copyVersion } = await read();
    for (const path of [`${FOLDER}/${NESTED}`, ...OTHERS]) {
      ({ copyVersion } = await apiPost<
        ApiOk<"v1/skills/:skillId/resources", "post">
      >(request, `/skills/${id}/resources`, {
        content: "Check it.",
        expectedCopyVersion: copyVersion,
        path,
      }));
    }
    await page.goto(`/knowledge/tools/skills/${id}`, { waitUntil: "commit" });
    await dragNestedRowToRoot(page);
    await expect
      .poll(async () => (await read()).resources.map(({ path }) => path), ready)
      .toContain(NESTED);
    await expectLastRowClear(page);
  } finally {
    await apiDelete(request, `/skills/${id}`);
  }
});
