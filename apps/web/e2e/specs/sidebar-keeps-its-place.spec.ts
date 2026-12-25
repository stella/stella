import type { Page } from "@playwright/test";

import { SIDEBAR_STATE_VALUES } from "../../src/components/sidebar/sidebar-state-cookie";
import { test as ownOrganizationTest } from "../helpers/own-organization-test";
import { waitForFiniteAnimations } from "../helpers/phone-layout";
import { seedSidebarState, sidebarToggle } from "../helpers/sidebar-state";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

/** Sub-pixel layout, never a visible step. */
const STILL_PX = 1;
/** A mark this faint cannot be made out. */
const VISIBLE_OPACITY = 0.05;
/** The open sidebar is 208px wider than the rail. */
const OPENING_PX = 200;
/** Search, a new chat, matters, the library and contacts are always there. */
const FEWEST_ENTRIES = 5;
/** With them, one recent matter, help and the account. */
const FEWEST_ROWS = FEWEST_ENTRIES + 3;

const matters = (page: Page) =>
  page.locator('[data-slot="sidebar-inner"] [data-entity-kind="matter"]');

/**
 * Reads, on every frame until it is told to stop, how wide the sidebar is and
 * how far each row's icon stands from the sidebar's start and top edge, and
 * the toggle from its far edge, which the toggle rides. An icon is the row's
 * visible mark nearest the start edge; nothing else may be drawn over it.
 */
const watchIcons = async (page: Page) =>
  await page.evaluateHandle((visibleOpacity) => {
    const sidebar = document.querySelector<HTMLElement>(
      '[data-slot="sidebar-inner"]',
    );
    const toggle = sidebar?.querySelector<HTMLElement>(
      '[data-slot="sidebar-header"] [data-sidebar="trigger"]',
    );
    if (!sidebar || !toggle) {
      throw new TypeError("The sidebar or its toggle is missing");
    }
    const rtl = document.documentElement.dir === "rtl";
    const isVisible = (mark: Element) => {
      let opacity = 1;
      for (
        let element: Element | null = mark;
        element && element !== sidebar;
        element = element.parentElement
      ) {
        opacity *= Number(getComputedStyle(element).opacity);
      }
      return opacity > visibleOpacity;
    };
    const read = () => {
      const frame = sidebar.getBoundingClientRect();
      const button = toggle.getBoundingClientRect();
      const toggleX = button.left + button.width / 2;
      const rows = [
        ...sidebar.querySelectorAll('[data-sidebar="menu-item"]'),
      ].map((row) => {
        const [icon, ...others] = [
          ...row.querySelectorAll("svg:not(svg svg), [data-slot=avatar], kbd"),
        ]
          .filter(isVisible)
          .map((mark) => mark.getBoundingClientRect())
          .filter((box) => box.width > 0)
          .map((box) => {
            const x = box.left + box.width / 2;
            return {
              box,
              start: rtl ? frame.right - x : x - frame.left,
              top: box.top + box.height / 2 - frame.top,
            };
          })
          .toSorted((left, right) => left.start - right.start);
        if (!icon) {
          return null;
        }
        return {
          covered: others.some(
            ({ box }) =>
              box.left < icon.box.right &&
              box.right > icon.box.left &&
              box.top < icon.box.bottom &&
              box.bottom > icon.box.top,
          ),
          start: icon.start,
          top: icon.top,
        };
      });
      return {
        icons: [
          ...rows,
          {
            covered: false,
            start: rtl ? toggleX - frame.left : frame.right - toggleX,
            top: button.top + button.height / 2 - frame.top,
          },
        ],
        width: frame.width,
      };
    };
    const frames = [read()];
    let watching = true;
    const readEveryFrame = () => {
      if (watching) {
        frames.push(read());
        requestAnimationFrame(readEveryFrame);
      }
    };
    requestAnimationFrame(readEveryFrame);
    return {
      stop: () => {
        watching = false;
        return [...frames, read()];
      },
    };
  }, VISIBLE_OPACITY);

// In an organization of its own: a matter that another test creates or deletes
// would add or take away a recent matter while the sidebar is watched.
for (const direction of ["ltr", "rtl"] as const) {
  ownOrganizationTest(
    `opening and closing the sidebar moves no icon (${direction})`,
    async ({ page, request }) => {
      const workspace = await createTestWorkspace(request, "sidebar-place");
      // Visiting the matter lists it under the sidebar's recent matters. The
      // list of matters then has none open, whose own entries only the open
      // sidebar shows.
      await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
        waitUntil: "commit",
      });
      await expect(matters(page)).toHaveCount(1, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await page.goto("/workspaces", { waitUntil: "commit" });
      await expect(matters(page)).toHaveCount(1, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expect(sidebarToggle(page)).toBeEnabled();
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);

      const sidebar = page.locator('[data-slot="sidebar"]');
      const { collapsed, expanded } = SIDEBAR_STATE_VALUES;
      const opened = (await sidebar.getAttribute("data-state")) === expanded;
      for (const state of opened
        ? [collapsed, expanded]
        : [expanded, collapsed]) {
        const watch = await watchIcons(page);
        await sidebarToggle(page).click();
        await expect(sidebar).toHaveAttribute("data-state", state);
        await waitForFiniteAnimations(page);
        const [before, ...frames] = await watch.evaluate(({ stop }) => stop());
        expect(before?.icons.length ?? 0).toBeGreaterThanOrEqual(FEWEST_ROWS);
        expect(
          Math.abs((frames.at(-1)?.width ?? 0) - (before?.width ?? 0)),
          `${state}: the sidebar's width changed while it was watched`,
        ).toBeGreaterThan(OPENING_PX);
        for (const [index, { icons }] of frames.entries()) {
          expect(icons, `${state}, frame ${index}: rows`).toHaveLength(
            before?.icons.length ?? 0,
          );
          for (const [row, icon] of icons.entries()) {
            const from = before?.icons.at(row);
            const moved =
              icon && from
                ? Math.hypot(icon.start - from.start, icon.top - from.top)
                : Number.POSITIVE_INFINITY;
            expect(
              moved,
              `${state}, frame ${index}: row ${row}`,
            ).toBeLessThanOrEqual(STILL_PX);
            expect(
              icon?.covered,
              `${state}, frame ${index}: something lies over the icon of row ${row}`,
            ).toBe(false);
          }
        }
      }
    },
  );
}

type SidebarPlaces = {
  /** What holds the sidebar. */
  root: string;
  /**
   * The toggle's glyph, the main entries, the separator, the foot. The recent
   * matters are left out: the server does not know them yet.
   */
  places: readonly string[];
};

const REAL_SIDEBAR = {
  root: '[data-slot="sidebar-container"]',
  places: [
    '[data-slot="sidebar-header"] [data-sidebar="trigger"] svg',
    '[data-slot="sidebar-content"] > [data-slot="sidebar-group"]:first-child [data-sidebar="menu-item"]',
    '[data-slot="sidebar-separator"]',
    '[data-slot="sidebar-footer"] [data-sidebar="menu-item"]',
  ],
} as const satisfies SidebarPlaces;

const LOADING_SIDEBAR = {
  root: '[data-slot="pending-sidebar"]',
  places: [
    '[data-pending-place="toggle"] svg',
    "[data-nav-item]",
    '[data-pending-place="separator"]',
    '[data-pending-place="foot"] > *',
  ],
} as const satisfies SidebarPlaces;

const readPlaces = async (page: Page, sidebar: SidebarPlaces) =>
  await page.evaluate(({ places, root }) => {
    const frame = document.querySelector(root)?.getBoundingClientRect();
    if (!frame) {
      throw new TypeError(`${root} is missing`);
    }
    return places.map((place) =>
      [...document.querySelectorAll(`${root} ${place}`)].map((element) => {
        const box = element.getBoundingClientRect();
        return {
          end: Math.round(frame.right - box.right),
          height: Math.round(box.height),
          top: Math.round(box.top - frame.top),
        };
      }),
    );
  }, sidebar);

for (const state of Object.values(SIDEBAR_STATE_VALUES)) {
  test(`the ${state} sidebar stands where its loading view did`, async ({
    baseURL,
    browser,
    page,
  }) => {
    await seedSidebarState({ baseURL, context: page.context(), state });
    await page.goto("/workspaces", { waitUntil: "commit" });
    await expect(sidebarToggle(page)).toBeEnabled({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await waitForFiniteAnimations(page);
    const real = await readPlaces(page, REAL_SIDEBAR);
    expect(real.at(1)?.length ?? 0).toBeGreaterThanOrEqual(FEWEST_ENTRIES);

    // Without JavaScript the page stays the server's paint: the loading view.
    const serverContext = await newWatchedContext(browser, {
      ...(baseURL === undefined ? {} : { baseURL }),
      javaScriptEnabled: false,
      storageState: await page.context().storageState(),
      viewport: page.viewportSize(),
    });
    try {
      const serverPage = await serverContext.newPage();
      await serverPage.goto("/workspaces", { waitUntil: "load" });
      expect(await readPlaces(serverPage, LOADING_SIDEBAR)).toEqual(real);
    } finally {
      await serverContext.close();
    }
  });
}
