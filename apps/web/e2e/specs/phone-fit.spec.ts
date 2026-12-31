// The measurements are taken inside the browser.
/// <reference lib="dom" />
import type { APIRequestContext, Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { apiDelete, apiWrite } from "../helpers/api";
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
/** What a name too long for its row keeps at least, beside a state and a
 *  button: three or four words. */
const MIN_LONG_NAME_WIDTH_PX = 160;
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
          (table) =>
            table.getBoundingClientRect().right > window.innerWidth + 1 ||
            (table.parentElement !== null &&
              table.parentElement.scrollWidth >
                table.parentElement.clientWidth + 1),
        )
        .map(() => "table wider than the screen");
      return [...hints, ...names, ...tables];
    },
    { minHintRoom: MIN_HINT_ROOM_PX, minNameWidth: MIN_CUT_NAME_WIDTH_PX },
  );

const openOnPhone = async (page: Page, path: string) => {
  await page.goto(path, { waitUntil: "commit" });
  await expect(page.locator(LOADED_MAIN)).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await waitForHydratedPage(page);
  await page.waitForLoadState("networkidle");
  await waitForStableGeometry(page, page.locator("main"));
};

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
    await openOnPhone(page, path);
    expect(await misfits(page)).toEqual([]);
  });
}

/** Longer than a phone's row, so the row has to shorten it. The lists run by
 *  name, so it also has to come early to be among the first rows. */
const longName = (kind: string) =>
  `Aaa ${kind} ${randomUUID().slice(0, 8)} for the long-term supply of components and related services in Central Europe`;

for (const { create, path } of [
  {
    path: "/contacts",
    create: async (request: APIRequestContext, name: string) => {
      const { id } = await apiWrite(request, {
        method: "put",
        path: "v1/contacts",
        body: {
          type: "organization",
          displayName: name,
          organizationName: name,
        },
      });
      return `/contacts/${id}`;
    },
  },
  {
    path: "/knowledge/playbooks",
    create: async (request: APIRequestContext, name: string) => {
      const { id } = await apiWrite(request, {
        method: "post",
        path: "v1/playbooks",
        body: { name, positions: { version: 3, items: [] } },
      });
      return `/playbooks/${id}`;
    },
  },
]) {
  test(`${path} leaves a long name room on a phone`, async ({
    page,
    request,
  }) => {
    const name = longName(path.slice(1));
    const record = await create(request, name);
    try {
      await openOnPhone(page, path);
      const shown = page.locator("main").getByText(name, { exact: true });
      await expect(shown.first()).toBeVisible();
      const width = await shown
        .first()
        .evaluate((element) => element.getBoundingClientRect().width);
      expect(width).toBeGreaterThan(MIN_LONG_NAME_WIDTH_PX);
      expect(await misfits(page)).toEqual([]);
    } finally {
      await apiDelete(request, record);
    }
  });
}
