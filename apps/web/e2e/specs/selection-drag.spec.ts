import type { Page } from "@playwright/test";
import path from "node:path";

import { UNGUARDED_SUFFIX } from "../fixtures/selection-drag.constants";
import {
  bundleFixture,
  openAppStyledFixture,
} from "../helpers/app-styled-fixture";
import { expect, test } from "../helpers/stable-geometry";

const fixture = { bundle: "" };
test.use({
  storageState: { cookies: [], origins: [] },
  viewport: { width: 900, height: 700 },
});
test.beforeAll(() => {
  fixture.bundle = bundleFixture(
    path.resolve(import.meta.dirname, "../fixtures/selection-drag.fixture.tsx"),
  );
});

/** Drags from the transcript's first line down through the bar that opens
 *  under the pointer, recording every selection the browser makes. */
const dragThroughToolbar = async (page: Page) => {
  await page.evaluate(() => {
    const side = window.document.querySelector('[data-testid="side"]');
    const seen = { reachedSide: false, longest: 0 };
    Object.assign(window, { selectionDragSeen: seen });
    window.document.addEventListener("selectionchange", () => {
      const selection = window.document.getSelection();
      if (selection === null || selection.rangeCount === 0 || side === null) {
        return;
      }
      seen.longest = Math.max(seen.longest, selection.toString().length);
      if (selection.getRangeAt(0).intersectsNode(side)) {
        seen.reachedSide = true;
      }
    });
  });
  const transcript = page.getByTestId("transcript");
  const box = await transcript.boundingBox();
  expect(box).not.toBeNull();
  const start = { x: (box?.x ?? 0) + 8, y: (box?.y ?? 0) + 10 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 200, start.y + 60, { steps: 8 });
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect(toolbar).toBeVisible();
  const bar = await toolbar.boundingBox();
  expect(bar).not.toBeNull();
  const barCentre = {
    x: (bar?.x ?? 0) + (bar?.width ?? 0) / 2,
    y: (bar?.y ?? 0) + (bar?.height ?? 0) / 2,
  };
  await page.mouse.move(barCentre.x, barCentre.y, { steps: 12 });
  await page.mouse.move(barCentre.x - 40, barCentre.y + 4, { steps: 6 });
  await page.mouse.up();
  return await page.evaluate(() => {
    const selection = window.document.getSelection();
    const final = selection?.toString().length ?? 0;
    const seen: unknown = Reflect.get(window, "selectionDragSeen");
    // The bar, when still open, takes the pointer again once the drag ends.
    const openBar = window.document.querySelector('[role="toolbar"]');
    const barPointerEvents =
      openBar === null ? null : window.getComputedStyle(openBar).pointerEvents;
    return { final, seen, barPointerEvents };
  });
};

test("a bar opening under a dragging pointer never takes the selection", async ({
  page,
  context,
}) => {
  await openAppStyledFixture({
    page,
    context,
    name: "selection-drag-fixture",
    bundle: fixture.bundle,
  });
  const { final, seen, barPointerEvents } = await dragThroughToolbar(page);
  expect(seen).toEqual({ reachedSide: false, longest: final });
  expect(final).toBeGreaterThan(0);
  expect(barPointerEvents).toBe("auto");
  await expect(page.locator("[data-selection-drag-inert]")).toHaveCount(0);
});

test("without the guard the same drag spills past the transcript", async ({
  page,
  context,
}) => {
  await openAppStyledFixture({
    page,
    context,
    name: `selection-drag-fixture${UNGUARDED_SUFFIX}`,
    bundle: fixture.bundle,
  });
  const { seen } = await dragThroughToolbar(page);
  expect(seen).toMatchObject({ reachedSide: true });
});
