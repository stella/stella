// The measurements are taken inside the browser.
/// <reference lib="dom" />
import type { Page } from "@playwright/test";

import { LOADED_MAIN } from "../helpers/app-shell";
import { waitForHydratedPage } from "../helpers/decision-reader";
import { waitForStableGeometry } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

/**
 * What a phone's width takes away without any element leaving the screen: a
 * name squeezed by the controls beside it, a search hint cut inside its field
 * and a table that hides its columns behind a sideways scroll.
 */
test.use({ viewport: { width: 390, height: 844 } });

/** Less than this shows no more than the first word or two of a name. */
const MIN_CUT_NAME_WIDTH_PX = 120;
const MIN_HINT_ROOM_PX = 24;

const misfits = async (page: Page) =>
  await page.evaluate(
    ({ minHintRoom, minNameWidth }) => {
      const context = document.createElement("canvas").getContext("2d");
      const hints = [...document.querySelectorAll("main input")].flatMap(
        (field) => {
          if (
            !(field instanceof HTMLInputElement) ||
            context === null ||
            field.clientWidth === 0
          ) {
            return [];
          }
          const style = getComputedStyle(field);
          context.font = style.font;
          const room =
            field.clientWidth -
            Number.parseFloat(style.paddingInlineStart) -
            Number.parseFloat(style.paddingInlineEnd);
          // A field folded to its icon shows no hint at all.
          const folded = room < minHintRoom;
          return !folded &&
            context.measureText(field.placeholder).width > room + 1
            ? [`hint cut: ${field.placeholder}`]
            : [];
        },
      );
      const names = [
        ...document.querySelectorAll<HTMLElement>(
          "main [data-slot=list-item-title]",
        ),
      ]
        .filter(
          (name) =>
            name.scrollWidth > name.clientWidth + 1 &&
            name.clientWidth < minNameWidth,
        )
        .map((name) => `name squeezed: ${name.textContent}`);
      const tables = [...document.querySelectorAll("main table")]
        .filter(
          ({ parentElement }) =>
            parentElement !== null &&
            parentElement.scrollWidth > parentElement.clientWidth + 1,
        )
        .map(() => "table wider than the screen");
      return [...hints, ...names, ...tables];
    },
    { minHintRoom: MIN_HINT_ROOM_PX, minNameWidth: MIN_CUT_NAME_WIDTH_PX },
  );

for (const path of [
  "/contacts",
  "/knowledge",
  "/knowledge/clauses",
  "/knowledge/library",
  "/knowledge/playbooks",
  "/knowledge/templates",
  "/knowledge/tools",
  "/workspaces",
]) {
  test(`${path} fits a phone`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator(LOADED_MAIN)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await waitForHydratedPage(page);
    await page.waitForLoadState("networkidle");
    await waitForStableGeometry(page, page.locator("main"));
    expect(await misfits(page)).toEqual([]);
  });
}
