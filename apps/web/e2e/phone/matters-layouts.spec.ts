/// <reference lib="dom" />
import type { APIRequestContext, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import * as v from "valibot";

import { apiGet, apiPost, apiPut } from "../helpers/api";
import {
  E2E_CLEANUP_TARGET_TYPE,
  registerDeferredE2eCleanup,
} from "../helpers/deferred-cleanup";
import { test } from "../helpers/storm-watch-fixture";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

// The route walk opens the matters page once, in its default layout, over
// whatever matters the stack holds, and its sideways rule reads the page, not
// the region the matters scroll in. This holds that region to the phone's
// width in every layout, with a matter whose name is longer than the screen
// and whose reference badge sits beside it: the cards grouped by client, the
// flat cards, and the table flat and grouped.

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const STORAGE_STATE = path.resolve(REPO_ROOT, ".playwright/storage-state.json");

// Invented, and wider than any phone at the card's type size: a name is laid
// out on one line, so only the card's own clipping may shorten it.
const LONG_MATTER_NAME =
  "Example Studio - 2024 Annual Records Examination (Synthetic Review Matter)";

const settingsSchema = v.object({ matterNumberingEnabled: v.boolean() });

/**
 * The boxes in the page's main region that scroll sideways. A table may scroll
 * inside its own scroller; nothing else on a phone should.
 */
const findSidewaysScrollers = async (page: Page): Promise<string[]> =>
  await page.evaluate(() => {
    const tolerance = 1;
    const scrollers: string[] = [];
    for (const box of document.querySelectorAll("main, main *")) {
      const { overflowX } = getComputedStyle(box);
      if (
        (overflowX === "auto" || overflowX === "scroll") &&
        box.scrollWidth > box.clientWidth + tolerance &&
        box.querySelector(":scope > table") === null
      ) {
        const classes = String(box.getAttribute("class") ?? "");
        scrollers.push(
          `<${box.tagName.toLowerCase()} class="${classes}"> is ${String(box.scrollWidth)}px wide in ${String(box.clientWidth)}px`,
        );
      }
    }
    return scrollers;
  });

/**
 * The boxes the long name scrolls in (the matters region and, in the table,
 * the table's own scroller), each with how far it reaches past either side of
 * the screen in px.
 */
const nameScrollerOverhangs = async (page: Page) =>
  await page
    .getByText(LONG_MATTER_NAME, { exact: true })
    .first()
    .evaluate((name) => {
      const overhangs: { box: string; start: number; end: number }[] = [];
      for (
        let box = name.parentElement;
        box !== null && box !== document.body;
        box = box.parentElement
      ) {
        const { overflowX } = getComputedStyle(box);
        if (overflowX === "auto" || overflowX === "scroll") {
          const rect = box.getBoundingClientRect();
          overhangs.push({
            box: String(box.getAttribute("class") ?? box.tagName),
            start: Math.max(0, Math.round(-rect.left)),
            end: Math.max(0, Math.round(rect.right - window.innerWidth)),
          });
        }
      }
      return overhangs;
    });

/** How far an element reaches past either side of the screen, in px. */
const screenOverhang = async (page: Page, text: string) =>
  await page
    .getByText(text, { exact: true })
    .first()
    .evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        start: Math.max(0, Math.round(-rect.left)),
        end: Math.max(0, Math.round(rect.right - window.innerWidth)),
      };
    });

const expectNoSidewaysScroll = async (page: Page, layout: string) => {
  await expect(
    page.getByText(LONG_MATTER_NAME, { exact: true }).first(),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  expect(
    await findSidewaysScrollers(page),
    `${layout}: the matters scroll sideways`,
  ).toEqual([]);
  const scrollers = await nameScrollerOverhangs(page);
  expect(scrollers, `${layout}: the matters scroll in no box`).not.toEqual([]);
  expect(
    scrollers.filter(({ start, end }) => start > 0 || end > 0),
    `${layout}: a box the matters scroll in runs past the screen`,
  ).toEqual([]);
};

/** The card's reference badge, beside the name, stays on the screen. */
const expectBadgeOnScreen = async (
  page: Page,
  layout: string,
  reference: string,
) => {
  await expect(page.getByText(reference, { exact: true })).toBeVisible();
  expect(
    await screenOverhang(page, reference),
    `${layout}: the reference badge runs past the screen`,
  ).toEqual({ start: 0, end: 0 });
};

const chooseGrouping = async (page: Page, option: string) => {
  await page.getByRole("button", { name: "Sort" }).click();
  await page
    .getByRole("group", { name: "Group by:" })
    .getByRole("menuitem", { name: option })
    .click();
  await page.keyboard.press("Escape");
};

test.describe("the matters never scroll sideways on a phone", () => {
  let apiRequest: APIRequestContext;
  let numberingWasEnabled = true;
  let reference = "";

  test.beforeAll(async ({ playwright }, testInfo) => {
    apiRequest = await playwright.request.newContext({
      storageState: STORAGE_STATE,
    });
    // The reference badge shows only while the firm numbers its matters.
    numberingWasEnabled = v.parse(
      settingsSchema,
      await apiGet(apiRequest, "/organization-settings"),
    ).matterNumberingEnabled;
    if (!numberingWasEnabled) {
      await apiPost(apiRequest, "/organization-settings", {
        matterNumberingEnabled: true,
      });
    }
    const id = randomUUID();
    reference = `SYNTH-2024-${id.slice(0, 8).toUpperCase()}`;
    await apiPut(apiRequest, "/workspaces", {
      id,
      name: LONG_MATTER_NAME,
      filePropertyName: "Documents",
      reference,
    });
    await registerDeferredE2eCleanup(testInfo.project.outputDir, {
      type: E2E_CLEANUP_TARGET_TYPE.WORKSPACE,
      id,
    });
  });

  test.afterAll(async () => {
    if (!numberingWasEnabled) {
      await apiPost(apiRequest, "/organization-settings", {
        matterNumberingEnabled: false,
      });
    }
    await apiRequest.dispose();
  });

  test("cards and table, grouped by client and flat", async ({ page }) => {
    await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Sort" })).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    await chooseGrouping(page, "Client");
    await expect(page.getByRole("button", { name: "Table" })).toBeVisible();
    await expectNoSidewaysScroll(page, "cards grouped by client");
    await expectBadgeOnScreen(page, "cards grouped by client", reference);

    await chooseGrouping(page, "No grouping");
    await expectNoSidewaysScroll(page, "cards");
    await expectBadgeOnScreen(page, "cards", reference);

    await page.getByRole("button", { name: "Table" }).click();
    await expect(page.getByRole("button", { name: "Grid" })).toBeVisible();
    await expectNoSidewaysScroll(page, "table");

    await chooseGrouping(page, "Client");
    await expectNoSidewaysScroll(page, "table grouped by client");
  });
});
