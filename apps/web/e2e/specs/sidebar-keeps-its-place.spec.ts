import type { Page } from "@playwright/test";

import { sidebarToggle } from "../helpers/sidebar-state";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

/** Sub-pixel layout, never a visible step. */
const STILL_PX = 1;

/**
 * Presses the toggle and reads, on every frame until its transitions have
 * ended, how wide the sidebar is and how far each row's icon stands from the sidebar's start and top edge, and
 * the toggle from its far edge, which the toggle rides. An icon is the row's
 * mark nearest the start edge.
 */
const watchIcons = async (page: Page) =>
  await page.evaluate(async () => {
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
    const read = () => {
      const frame = sidebar.getBoundingClientRect();
      const button = toggle.getBoundingClientRect();
      const toggleX = button.left + button.width / 2;
      const rows = [
        ...sidebar.querySelectorAll('[data-slot="sidebar-menu-item"]'),
      ].map((row) => {
        const centres = [...row.querySelectorAll("svg, [data-slot=avatar]")]
          .map((mark) => mark.getBoundingClientRect())
          .filter((box) => box.width > 0)
          .map((box) => {
            const x = box.left + box.width / 2;
            return {
              start: rtl ? frame.right - x : x - frame.left,
              top: box.top + box.height / 2 - frame.top,
            };
          })
          .toSorted((left, right) => left.start - right.start);
        return centres.at(0) ?? null;
      });
      return {
        icons: [
          ...rows,
          {
            start: rtl ? toggleX - frame.left : frame.right - toggleX,
            top: button.top + button.height / 2 - frame.top,
          },
        ],
        width: frame.width,
      };
    };
    const frames = [read()];
    let settled = false;
    const readEveryFrame = () => {
      frames.push(read());
      if (!settled) {
        requestAnimationFrame(readEveryFrame);
      }
    };
    toggle.click();
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
    readEveryFrame();
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map(async ({ finished }) => await finished),
    );
    settled = true;
    frames.push(read());
    return frames;
  });

for (const direction of ["ltr", "rtl"] as const) {
  test(`opening and closing the sidebar moves no icon (${direction})`, async ({
    page,
    request,
  }, testInfo) => {
    const workspace = await createTestWorkspace(request, "sidebar-place");
    try {
      // Visiting the matter lists it under the sidebar's recent matters.
      await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
        waitUntil: "commit",
      });
      await expect(
        page.locator('[data-slot="sidebar-inner"] [data-entity-kind="matter"]'),
      ).not.toHaveCount(0, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expect(sidebarToggle(page)).toBeEnabled();
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);

      for (const step of ["first press", "second press"]) {
        const [before, ...frames] = await watchIcons(page);
        expect(before?.icons.length ?? 0).toBeGreaterThan(5);
        // The sidebar did open or close while it was watched.
        expect(
          Math.abs((frames.at(-1)?.width ?? 0) - (before?.width ?? 0)),
          `${step}: width`,
        ).toBeGreaterThan(100);
        for (const [index, { icons }] of frames.entries()) {
          expect(icons, `${step}, frame ${index}: rows`).toHaveLength(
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
              `${step}, frame ${index}: row ${row}`,
            ).toBeLessThanOrEqual(STILL_PX);
          }
        }
      }
    } finally {
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
    }
  });
}
