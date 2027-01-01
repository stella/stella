// The e2e tsconfig is node-only; the measurement runs in the browser.
/// <reference lib="dom" />
import type { Page } from "@playwright/test";

import { toSafeId } from "@stll/api-contract/safe-id";

import { getStorageKey } from "../../src/consts";
import { watchApiActivity } from "../helpers/network";
import { apiJson, respond } from "../helpers/route-mock";
import type { ApiOk } from "../helpers/route-mock";
import { waitForStableGeometry } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { sweepViewSwitch } from "../helpers/view-switch-sweep";

type Templates = ApiOk<"v1/templates", "get">;

/** Room for the magnifier and a few typed characters. */
const MIN_SEARCH_WIDTH = 80;
/** The magnifier alone: Matters' search in a narrow row, and the least a
 *  search beside a chosen filter shrinks to there. */
const MIN_SEARCH_BUTTON_WIDTH = 28;
/** From here on a search beside a chosen filter is as wide as any other. */
const FILTERED_ROW_WIDTH = 592;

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

/** Controls the row cuts off or lays over each other, and search fields too
 *  narrow to use, per row width. */
const misfits = async (page: Page, rows: Row[]) =>
  await page
    .locator("[data-collection-toolbar-end]:visible")
    .evaluate(async (end, widths) => {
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
          if (isField && box.width < minSearchWidth) {
            found.push(`${String(width)}: search ${String(box.width)}`);
          }
          if (box.width === 0) {
            continue;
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
      return found;
    }, rows);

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
};

test.use({ viewport: { width: 1280, height: 800 } });

const openSidePanel = async (page: Page, lang: string) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
    getStorageKey("i18n"),
    JSON.stringify({ state: { lang }, version: 0 }),
  ] as const);
  await page.goto("/knowledge", { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="inspector-rail"] button').last().click();
};

const toolbarReady = async (page: Page) => {
  await expect(
    page.locator('[data-slot="inspector-panel-header"]'),
  ).toBeVisible();
  await expect(
    page
      .locator("[data-collection-toolbar-end]:visible")
      .locator("button, a")
      .first(),
  ).toBeVisible();
};

const LONG_TAG = "Commercial leases and related guarantees";

const TAGGED_TEMPLATE: Templates["items"][number] = {
  id: toSafeId<"template">("00000000-0000-4000-8000-000000000001"),
  name: "Lease",
  fileName: "lease.docx",
  fieldCount: 0,
  sizeBytes: 1,
  categoryId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  tags: [LONG_TAG],
  languages: ["en"],
  whenToUse: null,
  whenNotToUse: null,
  authorName: null,
  authorImage: null,
  usage: {
    uses: 0,
    people: 0,
    weekly: Array.from({ length: 13 }, () => 0),
    allTime: { uses: 0, lastUsedAt: null },
  },
  updatedBy: null,
};

const CHOSEN_JURISDICTIONS = 4;

for (const lang of ["cs", "de"]) {
  test(`collection toolbars fit beside the open side panel (${lang})`, async ({
    page,
  }) => {
    await openSidePanel(page, lang);
    for (const { path, minSearchWidth } of PAGES) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await toolbarReady(page);
      expect
        .soft(await misfits(page, rowsWithSearch(minSearchWidth)), path)
        .toEqual([]);
      await expectNamedActions(page, path);
    }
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
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === "/v1/templates",
      async (route) => {
        await respond(
          route,
          apiJson("v1/templates", "get", {
            items: [TAGGED_TEMPLATE],
            nextCursor: null,
            limit: 50,
            templatesCountLimit: 50,
          }),
        );
      },
    );
    await openSidePanel(page, lang);

    await page.goto(`/knowledge/tools?kind=${kind}`, {
      waitUntil: "domcontentloaded",
    });
    await toolbarReady(page);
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
    expect.soft(await misfits(page, FILTERED_ROWS), "tools").toEqual([]);

    await page.goto("/knowledge/templates", { waitUntil: "domcontentloaded" });
    await toolbarReady(page);
    await page
      .getByRole("button", { name: LONG_TAG, exact: true })
      .first()
      .click();
    await expect(
      page
        .locator('[data-slot="templates-toolbar"]')
        .getByRole("button", { name: LONG_TAG }),
    ).toBeVisible();
    expect.soft(await misfits(page, FILTERED_ROWS), "templates").toEqual([]);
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
    await openSidePanel(page, "de");
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await toolbarReady(page);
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
