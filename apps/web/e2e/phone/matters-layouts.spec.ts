/// <reference lib="dom" />
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import * as v from "valibot";

import { TOUCH_TARGET_REACH_PX } from "@stll/ui/touch-target";

import { apiGet, apiPost, apiPut } from "../helpers/api";
import { ROUTE_ERROR_HEADING } from "../helpers/app-shell";
import {
  E2E_CLEANUP_TARGET_TYPE,
  registerDeferredE2eCleanup,
} from "../helpers/deferred-cleanup";
import { findPhoneLayoutProblems } from "../helpers/phone-layout";
import { test } from "../helpers/storm-watch-fixture";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

// The route walk opens the matters page once, in its default layout, over
// whatever matters the stack holds, and its sideways rule reads the page, not
// the region the matters scroll in. This holds that region to the phone's
// width in every layout, with a matter whose name is longer than the screen
// and whose reference badge sits beside it: the cards grouped by client, the
// flat cards, and the table flat and grouped. On the flat cards it also holds
// the line naming a matter's client to a finger: the name opens the client,
// the rest of the line opens the matter.

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const STORAGE_STATE = path.resolve(REPO_ROOT, ".playwright/storage-state.json");

// Invented, and wider than any phone at the card's type size: a name is laid
// out on one line, so only the card's own clipping may shorten it.
const LONG_MATTER_NAME =
  "Example Studio - 2024 Annual Records Examination (Synthetic Review Matter)";

const settingsSchema = v.object({ matterNumberingEnabled: v.boolean() });

const createdSchema = v.object({ id: v.string() });

/** A matter with a client, whose flat card names that client in a link. */
type ClientCard = {
  matterId: string;
  matterName: string;
  contactId: string;
  clientName: string;
};

/**
 * What only a loaded page shows, never its loading view: the matter's
 * overview lists the activity that created it; the client's page links the
 * matters it is the client of.
 */
const matterPageLoaded = (page: Page, card: ClientCard) =>
  page.getByRole("button", { name: card.matterName }).first();
const clientPageLoaded = (page: Page, card: ClientCard) =>
  page.getByRole("link", { name: card.matterName }).first();

/**
 * The client link on a flat card: its box against its text, and the target a
 * coarse pointer gets, in px.
 */
const clientLinkGeometry = async (page: Page, clientName: string) =>
  await page
    .getByRole("link", { name: clientName, exact: true })
    .evaluate((link) => {
      const box = link.getBoundingClientRect();
      // The glyphs' extent: the text nodes' own boxes, not the boxes of the
      // elements around them, which stretch as wide as the link does.
      const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
      let left = Number.POSITIVE_INFINITY;
      let right = Number.NEGATIVE_INFINITY;
      for (
        let node = walker.nextNode();
        node !== null;
        node = walker.nextNode()
      ) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0) {
          left = Math.min(left, rect.left);
          right = Math.max(right, rect.right);
        }
      }
      const text = { width: Math.max(0, right - left) };
      const style = getComputedStyle(link);
      const padding =
        Number.parseFloat(style.paddingLeft) +
        Number.parseFloat(style.paddingRight);
      const target = getComputedStyle(link, "::after");
      const targetHeight = Number.parseFloat(target.height);
      const centre = box.top + box.height / 2;
      // The card's lines around the client's: the title's and the last one.
      const above = link.previousElementSibling?.getBoundingClientRect();
      const below = link.nextElementSibling?.getBoundingClientRect();
      return {
        boxWidth: Math.round(box.width),
        boxHeight: Math.round(box.height),
        textWidth: Math.round(text.width + padding),
        targetWidth: Math.round(Number.parseFloat(target.width)),
        targetHeight: Math.round(targetHeight),
        // How far the target reaches into the line above and below it.
        intoAbove: Math.max(
          0,
          Math.round((above?.bottom ?? 0) - (centre - targetHeight / 2)),
        ),
        intoBelow: Math.max(
          0,
          Math.round(
            centre +
              targetHeight / 2 -
              (below?.top ?? Number.POSITIVE_INFINITY),
          ),
        ),
      };
    });

/**
 * Where a finger lands on the card, scrolled to the screen's middle: on the
 * client's name, just above it (in the target, outside the text), in the
 * empty end of its line, or on the team and time of the last activity.
 */
const clientCardPoints = async (page: Page, clientName: string) =>
  await page
    .getByRole("link", { name: clientName, exact: true })
    .evaluate((element) => {
      // The link is a line of the card, so its parent is the card's box.
      const card = element.parentElement ?? element;
      card.scrollIntoView({ block: "center", inline: "nearest" });
      const box = element.getBoundingClientRect();
      const cardBox = card.getBoundingClientRect();
      const middle = box.top + box.height / 2;
      return {
        name: { x: box.left + box.width / 2, y: middle },
        overName: { x: box.left + box.width / 2, y: box.top - 1 },
        beside: { x: cardBox.right - 16, y: middle },
        activity: { x: cardBox.right - 16, y: cardBox.bottom - 12 },
        onScreen:
          cardBox.top >= 0 &&
          cardBox.bottom <= window.innerHeight &&
          cardBox.left >= 0 &&
          cardBox.right <= window.innerWidth,
      };
    });

/** Taps one point of the client's card, checks where it led, and comes back. */
const expectTapOpens = async (
  page: Page,
  card: ClientCard,
  tap: {
    point: "name" | "overName" | "beside" | "activity";
    opens: RegExp;
    /** What the destination shows once it has loaded. */
    loaded: (page: Page, card: ClientCard) => Locator;
    what: string;
  },
) => {
  const points = await clientCardPoints(page, card.clientName);
  expect(points.onScreen, `${tap.what}: the card is on the screen`).toBe(true);
  await page.touchscreen.tap(points[tap.point].x, points[tap.point].y);
  await expect(page, tap.what).toHaveURL(tap.opens);
  await expect(
    tap.loaded(page, card),
    `${tap.what}: the page loaded`,
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  await expect(
    page.getByRole("heading", { name: ROUTE_ERROR_HEADING }),
  ).toHaveCount(0);
  await page.goBack({ waitUntil: "commit" });
  await expect(
    page.getByRole("link", { name: card.clientName, exact: true }),
  ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
};

/**
 * The flat card's client line on a phone: the link hugs the name and a
 * finger gets the shared reach around it. A tap on the name opens the client; a tap
 * beside it, or on the team and the time of the last activity, opens the
 * matter.
 */
const expectClientLineTargets = async (page: Page, card: ClientCard) => {
  const geometry = await clientLinkGeometry(page, card.clientName);
  expect(
    geometry.boxWidth,
    "the client link is wider than its name",
  ).toBeLessThanOrEqual(geometry.textWidth + 1);
  expect(
    {
      width: geometry.targetWidth - geometry.boxWidth,
      height: geometry.targetHeight - geometry.boxHeight,
    },
    "the client link's touch target does not take the shared reach",
  ).toEqual({
    width: 2 * TOUCH_TARGET_REACH_PX,
    height: 2 * TOUCH_TARGET_REACH_PX,
  });
  expect(
    { above: geometry.intoAbove, below: geometry.intoBelow },
    "the client link's touch target reaches into the card's other lines",
  ).toEqual({ above: 0, below: 0 });

  const opensMatter = new RegExp(
    `/workspaces/${card.matterId}(?:[/?#]|$)`,
    "u",
  );
  await expectTapOpens(page, card, {
    point: "beside",
    opens: opensMatter,
    loaded: matterPageLoaded,
    what: "a tap beside the client name opens the matter",
  });
  await expectTapOpens(page, card, {
    point: "activity",
    opens: opensMatter,
    loaded: matterPageLoaded,
    what: "a tap on the last activity opens the matter",
  });
  const opensClient = new RegExp(`/contacts/${card.contactId}(?:[/?#]|$)`, "u");
  await expectTapOpens(page, card, {
    point: "name",
    opens: opensClient,
    loaded: clientPageLoaded,
    what: "a tap on the client name opens the client",
  });
  await expectTapOpens(page, card, {
    point: "overName",
    opens: opensClient,
    loaded: clientPageLoaded,
    what: "a tap just above the client name opens the client",
  });
};

/**
 * The boxes in the page's main region that scroll sideways. Include the table’s own scroller.
 */
const findSidewaysScrollers = async (page: Page): Promise<string[]> =>
  await page.evaluate(() => {
    const tolerance = 1;
    const scrollers: string[] = [];
    for (const box of document.querySelectorAll("main, main *")) {
      const { overflowX } = getComputedStyle(box);
      if (
        (overflowX === "auto" || overflowX === "scroll") &&
        box.scrollWidth > box.clientWidth + tolerance
      ) {
        const classes = box.getAttribute("class") ?? "";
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
            box: box.getAttribute("class") ?? box.tagName,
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
  // The route walk applies these rules to the default layout only.
  expect(
    await findPhoneLayoutProblems(page),
    `${layout}: breaks the phone layout rules`,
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

/**
 * Screen readers match a cell to the head at the same position, so every row
 * holds as many shown cells as its table holds shown heads.
 */
const expectHeadsMatchCells = async (page: Page) => {
  const tables = await page.locator("main table").evaluateAll((elements) =>
    elements.map((table) => {
      const shown = (selector: string, root: Element) =>
        [...root.querySelectorAll(selector)].filter((cell) =>
          cell.checkVisibility(),
        ).length;
      return {
        heads: shown("thead th", table),
        rows: [...table.querySelectorAll("tbody tr")].map((row) =>
          shown("td", row),
        ),
      };
    }),
  );
  expect(tables, "no table is shown").not.toEqual([]);
  for (const { heads, rows } of tables) {
    expect(rows, "a table shows no matters").not.toEqual([]);
    expect(rows, "a row's cells do not match the table's heads").toEqual(
      rows.map(() => heads),
    );
  }
};

/** A client name with nowhere to break stays inside its group's band. */
const expectLongClientInBand = async (page: Page, clientName: string) => {
  const overhang = await page
    .getByRole("heading", { name: clientName, exact: true })
    .evaluate((heading, name) => {
      const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
      const band = heading.closest("[data-group-id]");
      let text = walker.nextNode();
      while (text !== null && text.nodeValue !== name) {
        text = walker.nextNode();
      }
      if (band === null || text === null) {
        return null;
      }
      text.nodeValue = "x".repeat(80);
      const past = [...band.querySelectorAll("*")].map(
        (part) =>
          part.getBoundingClientRect().right -
          band.getBoundingClientRect().right,
      );
      text.nodeValue = name;
      return Math.max(0, Math.round(Math.max(...past)));
    }, clientName);
  expect(overhang, "a long client name runs past its band").toBe(0);
};

/** A longer date than English has wraps inside its narrow column. */
const expectLongDateInColumn = async (page: Page) => {
  const overhang = await page
    .locator("main table tbody tr")
    .first()
    .evaluate((row) => {
      // The phone shows one column of figures; the hidden ones have no width.
      const shownCells = [...row.querySelectorAll("td")].filter(
        (td) =>
          td.getBoundingClientRect().width > 0 &&
          td.querySelector(".tabular-nums") !== null,
      );
      const cell = shownCells.at(0);
      const date = cell?.querySelector(".tabular-nums")?.firstChild;
      if (shownCells.length !== 1 || !cell || !(date instanceof Text)) {
        return null;
      }
      const shown = date.data;
      date.data = "la semaine dernière";
      const range = document.createRange();
      range.selectNodeContents(date);
      const past =
        cell.getBoundingClientRect().left - range.getBoundingClientRect().left;
      date.data = shown;
      return Math.max(0, Math.round(past));
    });
  expect(overhang, "a long date runs out of its column").toBe(0);
};

const chooseGrouping = async (page: Page, option: string) => {
  await page
    .getByRole("button", { name: /^(?:No grouping|By client)$/u })
    .click();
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
  let clientCard: ClientCard | null = null;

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
    reference = `SYNTH-2024-${randomUUID().slice(0, 8).toUpperCase()}`;
    const { id } = await apiPut<{ id: string }>(apiRequest, "/workspaces", {
      name: LONG_MATTER_NAME,
      reference,
    });
    await registerDeferredE2eCleanup(testInfo.project.outputDir, {
      type: E2E_CLEANUP_TARGET_TYPE.WORKSPACE,
      id,
    });

    // A flat card names its matter's client in a link of its own.
    // Invented; the suffix keeps the name unique on a shared stack.
    const clientName = `Orrin Feldbrook ${randomUUID().slice(0, 8)}`;
    const { id: contactId } = v.parse(
      createdSchema,
      await apiPut(apiRequest, "/contacts", {
        type: "person",
        displayName: clientName,
        firstName: "Orrin",
        lastName: "Feldbrook",
      }),
    );
    await registerDeferredE2eCleanup(testInfo.project.outputDir, {
      type: E2E_CLEANUP_TARGET_TYPE.CONTACT,
      id: contactId,
    });
    const matterName = `Feldbrook licence review ${randomUUID().slice(0, 8)}`;
    const { id: matterId } = await apiPut<{ id: string }>(
      apiRequest,
      "/workspaces",
      { name: matterName, clientId: contactId },
    );
    await registerDeferredE2eCleanup(testInfo.project.outputDir, {
      type: E2E_CLEANUP_TARGET_TYPE.WORKSPACE,
      id: matterId,
    });
    clientCard = { matterId, matterName, contactId, clientName };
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

    await chooseGrouping(page, "By client");
    await page.getByRole("button", { name: "View", exact: true }).click();
    await page.getByRole("menuitem", { name: "Grid", exact: true }).click();
    await expect(page.locator("main table")).toHaveCount(0);
    await expectNoSidewaysScroll(page, "cards grouped by client");
    await expectBadgeOnScreen(page, "cards grouped by client", reference);

    await chooseGrouping(page, "No grouping");
    await expectNoSidewaysScroll(page, "cards");
    await expectBadgeOnScreen(page, "cards", reference);
    if (clientCard === null) {
      throw new Error("the client card was not created in beforeAll");
    }
    await expectClientLineTargets(page, clientCard);
    await expectNoSidewaysScroll(page, "cards, back from the taps");

    await page.getByRole("button", { name: "View", exact: true }).click();
    await page.getByRole("menuitem", { name: "Table", exact: true }).click();
    await expect(
      page.getByRole("table").getByText(LONG_MATTER_NAME, { exact: true }),
    ).toBeVisible();
    await expectNoSidewaysScroll(page, "table");
    await expectHeadsMatchCells(page);
    await expectLongDateInColumn(page);

    await chooseGrouping(page, "By client");
    await expectNoSidewaysScroll(page, "table grouped by client");
    await expectHeadsMatchCells(page);
    await expectLongClientInBand(page, clientCard.clientName);
  });

  test("the search opens from its magnifier's edge and a filter stays shown", async ({
    page,
  }) => {
    if (clientCard === null) {
      throw new Error("the client card was not created in beforeAll");
    }
    await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByText(clientCard.matterName, { exact: true }).first(),
    ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
    const toolbar = page.locator('[data-slot="matters-toolbar"]');
    const search = toolbar.getByRole("searchbox");
    const button = toolbar.locator('[data-slot="input-group"]');
    const closed = await button.boundingBox();
    if (closed === null) {
      throw new Error("the search has no box");
    }

    await page.touchscreen.tap(closed.x + 3, closed.y + closed.height / 2);
    await expect(search).toBeFocused();
    await expect
      .poll(async () => (await button.boundingBox())?.width ?? 0)
      .toBeGreaterThan(closed.width * 2);
    await search.fill(clientCard.matterName);
    await search.blur();

    await expect
      .poll(async () => await button.boundingBox())
      .toMatchObject({ width: closed.width, height: closed.height });
    const chip = page
      .getByRole("button", { name: "Clear search" })
      .filter({ hasText: clientCard.matterName });
    await expect(chip).toBeVisible();
    await expect(page.getByText(LONG_MATTER_NAME, { exact: true })).toHaveCount(
      0,
    );
    expect(
      await findPhoneLayoutProblems(page),
      "a filtered list breaks the phone layout rules",
    ).toEqual([]);

    await chip.click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(
      page.getByText(LONG_MATTER_NAME, { exact: true }).first(),
    ).toBeVisible();
  });
});
