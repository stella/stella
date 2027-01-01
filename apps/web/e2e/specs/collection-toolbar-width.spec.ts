// The e2e tsconfig is node-only; the measurement runs in the browser.
/// <reference lib="dom" />
import type { Page } from "@playwright/test";

import { getStorageKey } from "../../src/consts";
import { expect, test } from "../helpers/test";

const PATHS = [
  "/knowledge",
  "/knowledge/tools",
  "/knowledge/templates",
  "/knowledge/playbooks",
  "/knowledge/clauses",
  "/chat/history",
  "/workspaces",
];
const ROW_WIDTHS = [null, 320, 400, 448, 512, 600, 672, 760, 900];

/** Controls the row cuts off or lays over each other, per row width. */
const misfits = async (page: Page) =>
  await page
    .locator("[data-collection-toolbar-end]:visible")
    .evaluate(async (end, widths) => {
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
          if (box.width === 0 || nested) {
            continue;
          }
          if (box.left < previousEnd - 1 || box.right > bounds.right + 1) {
            found.push(`${String(width)}: ${control.textContent}`);
          }
          previousEnd = box.right;
        }
      }
      return found;
    }, ROW_WIDTHS);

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
    for (const path of PATHS) {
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
      expect.soft(await misfits(page), path).toEqual([]);
    }
  });
}
