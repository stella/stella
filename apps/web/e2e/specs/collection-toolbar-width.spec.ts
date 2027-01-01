// The e2e tsconfig is node-only; the measurement runs in the browser.
/// <reference lib="dom" />
import type { Page } from "@playwright/test";

import { getStorageKey } from "../../src/consts";
import arabic from "../../src/i18n/langs/ar.json" with { type: "json" };
import czech from "../../src/i18n/langs/cs.json" with { type: "json" };
import {
  fillCollections,
  FILLED_ROW,
  FILLED_TEMPLATE_TAG,
} from "../helpers/filled-collections";
import { watchApiActivity } from "../helpers/network";
import { waitForStableGeometry } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { sweepViewSwitch } from "../helpers/view-switch-sweep";

/** Room for the magnifier and a few typed characters. */
const MIN_SEARCH_WIDTH = 80;
/** The magnifier alone: Matters' search in a narrow row, and the least a
 *  search beside a chosen filter shrinks to there. */
const MIN_SEARCH_BUTTON_WIDTH = 28;
/** From here on a search beside a chosen filter is as wide as any other. */
const FILTERED_ROW_WIDTH = 592;

/** Whether the page's rows end in a menu button, and when it shows. */
type RowMenus = "always" | "on hover" | "none";

type CollectionPage = {
  path: string;
  minSearchWidth: number;
  /** The name of a row the page lists; `null` for stella's own catalogue. */
  row: string | null;
  rowMenus: RowMenus;
};

const PAGES: CollectionPage[] = [
  {
    path: "/knowledge",
    minSearchWidth: MIN_SEARCH_WIDTH,
    row: FILLED_ROW.template,
    rowMenus: "none",
  },
  {
    path: "/knowledge/library",
    minSearchWidth: MIN_SEARCH_WIDTH,
    row: FILLED_ROW.book,
    rowMenus: "always",
  },
  {
    path: "/knowledge/tools",
    minSearchWidth: MIN_SEARCH_WIDTH,
    row: null,
    rowMenus: "always",
  },
  {
    path: "/knowledge/templates",
    minSearchWidth: MIN_SEARCH_WIDTH,
    row: FILLED_ROW.template,
    rowMenus: "always",
  },
  {
    path: "/knowledge/playbooks",
    minSearchWidth: MIN_SEARCH_WIDTH,
    row: FILLED_ROW.playbook,
    rowMenus: "none",
  },
  {
    path: "/knowledge/clauses",
    minSearchWidth: MIN_SEARCH_WIDTH,
    row: FILLED_ROW.clause,
    rowMenus: "none",
  },
  {
    path: "/chat/history",
    minSearchWidth: MIN_SEARCH_WIDTH,
    row: FILLED_ROW.chat,
    rowMenus: "on hover",
  },
  {
    path: "/workspaces",
    minSearchWidth: MIN_SEARCH_BUTTON_WIDTH,
    row: FILLED_ROW.matter,
    rowMenus: "always",
  },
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

type Row = { width: number | null; minSearchWidth: number };

const rowsWithSearch = (minSearchWidth: number): Row[] =>
  ROW_WIDTHS.map((width) => ({ width, minSearchWidth }));

const FILTERED_ROWS: Row[] = ROW_WIDTHS.map((width) => ({
  width,
  minSearchWidth:
    width !== null && width >= FILTERED_ROW_WIDTH
      ? MIN_SEARCH_WIDTH
      : MIN_SEARCH_BUTTON_WIDTH,
}));

/** A field as it is drawn: a search field, or a combobox with its arrow. */
const FIELD = '[data-slot="input-group"], :has(> [data-slot="input-control"])';
/** What the row lays out, each as one control; a tab list stands for its
 *  tabs, a field for the buttons in it. */
const CONTROLS = `button, a, [role="tablist"], ${FIELD}`;
const IN_A_CONTROL = `[inert], [role="tablist"], ${FIELD}`;

/** A row of a page's list, and the menu button at its end. */
const LIST_ROW = "main :is(li, tbody tr)";
const ROW_MENU = `:is(${LIST_ROW}) button[aria-haspopup]`;

/** Controls the row cuts off, squeezes to nothing or lays over each other,
 *  and search fields too narrow to use, per row width. A control the row
 *  hides on purpose draws no box at all (`display: none`) or is inert. */
const misfits = async (page: Page, rows: Row[]) =>
  await page.locator("[data-collection-toolbar-end]:visible").evaluate(
    async (end, { widths, controls, inAControl }) => {
      const row = end.parentElement;
      if (row === null) {
        throw new TypeError("The toolbar's end slot has no row");
      }
      const found: string[] = [];
      for (const { width, minSearchWidth } of widths) {
        row.style.width = width === null ? "" : `${String(width)}px`;
        // The view switch measures again after the resize.
        for (let frame = 0; frame < 3; frame += 1) {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => resolve());
          });
        }
        const bounds = row.getBoundingClientRect();
        // Distances from the row's start, which is its right edge in Arabic.
        const isRtl = getComputedStyle(row).direction === "rtl";
        let previousEnd = 0;
        for (const control of row.querySelectorAll(controls)) {
          const box = control.getBoundingClientRect();
          const nested = control.parentElement?.closest(inAControl);
          if (nested || control.getClientRects().length === 0) {
            continue;
          }
          const isField = control.matches('[data-slot="input-group"]');
          if (isField && box.width < minSearchWidth) {
            found.push(`${String(width)}: search ${String(box.width)}`);
          }
          if (box.width === 0) {
            found.push(
              `${String(width)}: no width: ${control.getAttribute("aria-label") ?? control.textContent}`,
            );
          }
          if (
            control.matches('[role="tablist"]') &&
            control.scrollWidth > control.clientWidth + 1
          ) {
            found.push(`${String(width)}: narrower than its tabs`);
          }
          const start = isRtl
            ? bounds.right - box.right
            : box.left - bounds.left;
          const controlEnd = start + box.width;
          if (start < previousEnd - 1 || controlEnd > bounds.width + 1) {
            found.push(`${String(width)}: ${control.textContent}`);
          }
          previousEnd = controlEnd;
        }
      }
      row.style.width = "";
      return found;
    },
    { widths: rows, controls: CONTROLS, inAControl: IN_A_CONTROL },
  );

/** Controls of the row, and menus at the end of the list's rows, that a
 *  clipping ancestor or the window cuts off from sight, at the row's own
 *  width. Finding nothing to check is a fault too, and so is a menu on a
 *  page named as having none. */
const outOfSight = async (page: Page, rowMenus: RowMenus) =>
  await page.locator("[data-collection-toolbar-end]:visible").evaluate(
    (end, { controls, menu, menus }) => {
      const row = end.parentElement;
      if (row === null) {
        throw new TypeError("The toolbar's end slot has no row");
      }
      const cut = (control: Element) => {
        const box = control.getBoundingClientRect();
        let left = 0;
        let right = document.documentElement.clientWidth;
        for (
          let ancestor = control.parentElement;
          ancestor !== null;
          ancestor = ancestor.parentElement
        ) {
          if (getComputedStyle(ancestor).overflowX !== "visible") {
            const clip = ancestor.getBoundingClientRect();
            left = Math.max(left, clip.left);
            right = Math.min(right, clip.right);
          }
        }
        return box.left < left - 1 || box.right > right + 1;
      };
      const shown = (control: Element) =>
        control.getClientRects().length > 0 &&
        control.closest("[inert]") === null;
      const inRow = [...row.querySelectorAll(controls)].filter(shown);
      const inList = [...document.querySelectorAll(menu)];
      const shownInList = inList.filter(shown);
      return [
        ...(inRow.length === 0 ? ["no control in the row"] : []),
        ...(menus !== "none" && shownInList.length === 0
          ? ["no menu in the list's rows"]
          : []),
        ...(menus === "none" && inList.length > 0
          ? ["a menu in the list's rows"]
          : []),
        ...[...inRow, ...shownInList]
          .filter(cut)
          .map(
            (control) =>
              control.getAttribute("aria-label") ?? control.textContent,
          ),
      ];
    },
    { controls: CONTROLS, menu: ROW_MENU, menus: rowMenus },
  );

const expectInSight = async (
  page: Page,
  { path, rowMenus }: Pick<CollectionPage, "path" | "rowMenus">,
) => {
  if (rowMenus === "on hover") {
    // By coordinates: `hover()` may scroll a cut row into view.
    const box = await page
      .locator(LIST_ROW)
      .filter({ has: page.locator("button[aria-haspopup]") })
      .first()
      .boundingBox();
    if (box === null) {
      throw new TypeError(`${path} lists no row with a menu`);
    }
    await page.mouse.move(box.x + 40, box.y + box.height / 2);
  }
  await expect
    .configure({ soft: true })
    .poll(async () => await outOfSight(page, rowMenus), {
      message: `${path}: controls out of sight`,
      timeout: 5000,
    })
    .toEqual([]);
};

const CHAT_HISTORY_FIELDS =
  '[data-slot="chat-history-toolbar"] input[placeholder]';

/** The chat history's fields (its search and its matter filter) that cut off
 *  their placeholder. */
const cutPlaceholders = async (page: Page) =>
  await page.locator(CHAT_HISTORY_FIELDS).evaluateAll((fields) =>
    fields.flatMap((field) => {
      if (!(field instanceof HTMLInputElement)) {
        throw new TypeError("The toolbar's field is not an input");
      }
      const style = getComputedStyle(field);
      const words = document.createElement("span");
      words.textContent = field.placeholder;
      words.style.cssText = `position: absolute; white-space: nowrap; font: ${style.font}`;
      document.body.append(words);
      const needed = words.getBoundingClientRect().width;
      words.remove();
      const room =
        field.getBoundingClientRect().width -
        Number.parseFloat(style.paddingInlineStart) -
        Number.parseFloat(style.paddingInlineEnd);
      return needed > room + 1 ? [field.placeholder] : [];
    }),
  );

/** Every action in the row's end slot is named at every width, also where
 *  only its icon shows. */
const expectNamedActions = async (page: Page, path: string) => {
  const end = page.locator("[data-collection-toolbar-end]:visible");
  for (const width of ROW_WIDTHS) {
    await end.evaluate((slot, rowWidth) => {
      if (slot.parentElement !== null) {
        slot.parentElement.style.width =
          rowWidth === null ? "" : `${String(rowWidth)}px`;
      }
    }, width);
    for (const action of await end
      .locator("button, a")
      .filter({ visible: true })
      .all()) {
      await expect
        .soft(action, `${path} at ${String(width)}`)
        .toHaveAccessibleName(/\S/u);
    }
  }
  await end.evaluate((slot) => {
    if (slot.parentElement !== null) {
      slot.parentElement.style.width = "";
    }
  });
};

test.use({ viewport: { width: 1280, height: 800 } });

const setLanguage = async (page: Page, lang: string) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
    getStorageKey("i18n"),
    JSON.stringify({ state: { lang }, version: 0 }),
  ] as const);
};

const openSidePanel = async (page: Page, lang: string) => {
  await setLanguage(page, lang);
  await page.goto("/knowledge", { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="inspector-rail"] button').last().click();
};

const toolbarReady = async (
  page: Page,
  path: string,
  panel: "open" | "closed" = "open",
) => {
  await expect(
    page.locator('[data-slot="inspector-panel-header"]'),
    `${path}: side panel ${panel}`,
  ).toBeVisible({ visible: panel === "open" });
  await expect(
    page
      .locator("[data-collection-toolbar-end]:visible")
      .locator("button, a")
      .first(),
    `${path}: toolbar`,
  ).toBeVisible();
};

/** Open a page and wait for its toolbar and its rows: a list column can only
 *  grow once the rows are in it. */
const openCollection = async (
  page: Page,
  { path, row }: CollectionPage,
  panel: "open" | "closed",
) => {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await toolbarReady(page, path, panel);
  const list = page.getByRole("main");
  await expect(
    (row === null ? list.getByRole("listitem") : list.getByText(row))
      .filter({ visible: true })
      .first(),
    `${path}: rows`,
  ).toBeVisible();
};

const CHOSEN_JURISDICTIONS = 4;

for (const lang of ["cs", "de"]) {
  for (const collection of PAGES) {
    const { path, minSearchWidth } = collection;
    test(`${path} toolbar fits beside the open side panel (${lang})`, async ({
      page,
    }) => {
      await fillCollections(page);
      await openSidePanel(page, lang);
      await openCollection(page, collection, "open");
      await expectInSight(page, collection);
      expect
        .soft(await misfits(page, rowsWithSearch(minSearchWidth)), path)
        .toEqual([]);
      await expectNamedActions(page, path);
    });
  }
}

for (const collection of PAGES) {
  test(`${collection.path} toolbar is in sight with the side panel closed`, async ({
    page,
  }) => {
    await fillCollections(page);
    await setLanguage(page, "cs");
    await openCollection(page, collection, "closed");
    await expectInSight(page, collection);
  });
}

// A kind with a long name in each language, as the view menu shows it.
for (const { lang, kind } of [
  { lang: "cs", kind: "skill" },
  { lang: "de", kind: "mcp" },
  { lang: "ar", kind: "mcp" },
]) {
  test(`collection toolbars fit with filters chosen (${lang})`, async ({
    page,
  }) => {
    await fillCollections(page);
    await openSidePanel(page, lang);

    await page.goto(`/knowledge/tools?kind=${kind}`, {
      waitUntil: "domcontentloaded",
    });
    await toolbarReady(page, "/knowledge/tools");
    await page
      .locator('[data-slot="tools-toolbar"] button[aria-haspopup="dialog"]')
      .click();
    const unchosen = page.getByRole("button", {
      name: /^[A-Z]{2}$/u,
      pressed: false,
    });
    for (let chosen = 0; chosen < CHOSEN_JURISDICTIONS; chosen += 1) {
      await unchosen.first().click();
    }
    await page.keyboard.press("Escape");
    await expectInSight(page, {
      path: "/knowledge/tools",
      rowMenus: "always",
    });
    expect.soft(await misfits(page, FILTERED_ROWS), "tools").toEqual([]);

    await page.goto("/knowledge/templates", { waitUntil: "domcontentloaded" });
    await toolbarReady(page, "/knowledge/templates");
    await page
      .getByRole("button", { name: FILLED_TEMPLATE_TAG, exact: true })
      .first()
      .click();
    await expect(
      page
        .locator('[data-slot="templates-toolbar"]')
        .getByRole("button", { name: FILLED_TEMPLATE_TAG }),
    ).toBeVisible();
    await expect(page.locator(ROW_MENU).first()).toBeVisible();
    await expectInSight(page, {
      path: "/knowledge/templates",
      rowMenus: "always",
    });
    expect.soft(await misfits(page, FILTERED_ROWS), "templates").toEqual([]);
  });
}

for (const { lang, messages } of [
  { lang: "cs", messages: czech },
  { lang: "ar", messages: arabic },
]) {
  test(`chat history shows its fields' words (${lang})`, async ({ page }) => {
    await fillCollections(page);
    await setLanguage(page, lang);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/chat/history", { waitUntil: "domcontentloaded" });
    await expect(page.locator(CHAT_HISTORY_FIELDS)).toHaveCount(2);
    await expect
      .poll(async () => await cutPlaceholders(page), "on a phone")
      .toEqual([]);

    // The narrowest row with the long search words (`md`).
    await page.setViewportSize({ width: 768, height: 1024 });
    await expect(page.locator(CHAT_HISTORY_FIELDS).first()).toHaveAttribute(
      "placeholder",
      messages.chat.history.search,
    );
    await expect
      .poll(async () => await cutPlaceholders(page), "on a tablet")
      .toEqual([]);

    await page.setViewportSize({ width: 1280, height: 800 });
    await openSidePanel(page, lang);
    await page.goto("/chat/history", { waitUntil: "domcontentloaded" });
    await toolbarReady(page, "/chat/history");
    await expect(page.locator(CHAT_HISTORY_FIELDS)).toHaveCount(2);
    await expect
      .poll(async () => await cutPlaceholders(page), "beside the side panel")
      .toEqual([]);
  });
}

/** Wide enough for every German tab beside the other controls. */
const WIDEST_SWEPT_ROW = 1500;
const SWEEP_STEP_PX = 8;

for (const path of ["/knowledge", "/knowledge/library", "/knowledge/tools"]) {
  test(`${path} changes between tabs and menu without flicker`, async ({
    page,
  }) => {
    const api = watchApiActivity(page);
    await fillCollections(page);
    await openSidePanel(page, "de");
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await toolbarReady(page, path);
    // A count that arrives later widens its tab, which would move the change.
    expect(
      await api.waitForQuiet({
        idleMs: 500,
        minimumObservationMs: 1000,
        timeoutMs: 20_000,
      }),
    ).toBe("idle");
    api.detach();
    const end = page.locator("[data-collection-toolbar-end]:visible");
    await waitForStableGeometry(page, end.locator(".."));
    const { forms, problems } = await sweepViewSwitch(end, {
      stepPx: SWEEP_STEP_PX,
      stops: [
        ...ROW_WIDTHS.filter((width) => width !== null),
        WIDEST_SWEPT_ROW,
      ],
    });
    expect(problems).toEqual([]);
    expect(forms, "the sweep saw both forms").toEqual(["menu", "tabs"]);
  });
}
