// The e2e tsconfig is node-only; the measurement runs in the browser.
/// <reference lib="dom" />
import type { Page } from "@playwright/test";

import { getStorageKey } from "../../src/consts";
import { expect, test } from "../helpers/test";

/** Room for the magnifier and a few typed characters. */
const MIN_SEARCH_WIDTH = 80;
/** In a narrow row Matters shows its search as a magnifier button. */
const MIN_SEARCH_BUTTON_WIDTH = 28;

const PAGES = [
  { path: "/knowledge", minSearchWidth: MIN_SEARCH_WIDTH },
  { path: "/knowledge/library", minSearchWidth: MIN_SEARCH_WIDTH },
  { path: "/knowledge/tools", minSearchWidth: MIN_SEARCH_WIDTH },
  { path: "/knowledge/templates", minSearchWidth: MIN_SEARCH_WIDTH },
  { path: "/knowledge/playbooks", minSearchWidth: MIN_SEARCH_WIDTH },
  { path: "/knowledge/clauses", minSearchWidth: MIN_SEARCH_WIDTH },
  { path: "/chat/history", minSearchWidth: MIN_SEARCH_WIDTH },
  { path: "/workspaces", minSearchWidth: MIN_SEARCH_BUTTON_WIDTH },
];
// Labels appear when the row's content box reaches 448, 576 and 672; the row
// is 16 wider (its padding), so 464, 592 and 688 are the tightest widths.
const ROW_WIDTHS = [
  null,
  320,
  400,
  448,
  464,
  512,
  576,
  592,
  600,
  672,
  688,
  760,
  900,
];

/** Controls the row cuts off or lays over each other, and search fields too
 *  narrow to use, per row width. */
const misfits = async (page: Page, minSearchWidth: number) =>
  await page.locator("[data-collection-toolbar-end]:visible").evaluate(
    async (end, { minWidth, widths }) => {
      const row = end.parentElement;
      if (row === null) {
        throw new TypeError("The toolbar's end slot has no row");
      }
      const found: string[] = [];
      for (const width of widths) {
        row.style.width = width === null ? "" : `${String(width)}px`;
        // The view switch measures again after the resize.
        for (let frame = 0; frame < 3; frame += 1) {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => resolve());
          });
        }
        const bounds = row.getBoundingClientRect();
        let previousEnd = bounds.left;
        for (const control of row.querySelectorAll(
          'button, a, [data-slot="input-group"]',
        )) {
          const box = control.getBoundingClientRect();
          const nested = control.parentElement?.closest(
            '[inert], [data-slot="input-group"], [role="tablist"]',
          );
          if (nested || control.getClientRects().length === 0) {
            continue;
          }
          const isField = control.matches('[data-slot="input-group"]');
          if (isField && box.width < minWidth) {
            found.push(`${String(width)}: search ${String(box.width)}`);
          }
          if (box.width === 0) {
            continue;
          }
          if (box.left < previousEnd - 1 || box.right > bounds.right + 1) {
            found.push(`${String(width)}: ${control.textContent}`);
          }
          previousEnd = box.right;
        }
      }
      return found;
    },
    { minWidth: minSearchWidth, widths: ROW_WIDTHS },
  );

test.use({ viewport: { width: 1280, height: 800 } });

for (const lang of ["cs", "de"]) {
  test(`collection toolbars fit beside the open side panel (${lang})`, async ({
    page,
  }) => {
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [
        getStorageKey("i18n"),
        JSON.stringify({ state: { lang }, version: 0 }),
      ] as const,
    );
    await page.goto("/knowledge", { waitUntil: "domcontentloaded" });
    await page.locator('[data-slot="inspector-rail"] button').last().click();
    for (const { path, minSearchWidth } of PAGES) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await expect(
        page.locator('[data-slot="inspector-panel-header"]'),
      ).toBeVisible();
      await expect(
        page
          .locator("[data-collection-toolbar-end]:visible")
          .locator("button, a")
          .first(),
      ).toBeVisible();
      expect.soft(await misfits(page, minSearchWidth), path).toEqual([]);
    }
  });
}
