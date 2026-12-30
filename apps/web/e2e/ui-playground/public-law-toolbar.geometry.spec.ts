/**
 * The public-law results toolbar's geometry.
 *
 * The count and every control share one quiet line wherever they fit, down to
 * a pane beside a chat. A summary with a long query stands above the controls
 * instead, cut to one line. Neither ever covers a control or scrolls the row
 * sideways. All of that is true by layout or not at all, so it is measured on
 * the bench at `/dev?visual=public-law-toolbar`, which mounts the product's own
 * toolbar.
 */

import type { Page } from "@playwright/test";

import {
  expect,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";

/** Mirrors PUBLIC_LAW_TOOLBAR_BENCH_WIDTHS; the spec stays out of the app graph. */
const BENCH_WIDTHS = [328, 448, 728, 1168] as const;

/** From here on the count and the controls share one line. */
const ONE_LINE_FROM_PX = 448;

/** The tallest control of the row (`size="xs"`), with room for a chip's border. */
const ONE_LINE_MAX_PX = 32;

const TOLERANCE_PX = 1;

type Box = { top: number; bottom: number; left: number; right: number };

const readGeometry = async (page: Page, section: string) => {
  const locator = page.locator(`[data-playground-section="${section}"]`);
  await waitForStableGeometry(page, locator);
  return await locator.evaluate((element) => {
    const toolbar = element.querySelector(
      '[data-slot="public-law-results-toolbar"]',
    );
    const summary = element.querySelector(
      '[data-slot="public-law-results-summary"]',
    );
    if (
      !(toolbar instanceof HTMLElement) ||
      !(summary instanceof HTMLElement)
    ) {
      throw new TypeError("public-law toolbar bench is not mounted");
    }
    const box = (target: Element): Box => {
      const { bottom, left, right, top } = target.getBoundingClientRect();
      return { bottom, left, right, top };
    };
    const line = summary.querySelector('[data-slot="truncated-text"]');
    return {
      controls: [...toolbar.querySelectorAll("button, [role='combobox']")].map(
        box,
      ),
      overflow: toolbar.scrollWidth - toolbar.clientWidth,
      resultsLine:
        line instanceof HTMLElement
          ? {
              height: line.getBoundingClientRect().height,
              lineHeight: Number.parseFloat(getComputedStyle(line).lineHeight),
              textOverflow: getComputedStyle(line).textOverflow,
            }
          : null,
      summary: box(summary),
      toolbar: box(toolbar),
    };
  });
};

const overlaps = (a: Box, b: Box) =>
  a.left < b.right - TOLERANCE_PX &&
  b.left < a.right - TOLERANCE_PX &&
  a.top < b.bottom - TOLERANCE_PX &&
  b.top < a.bottom - TOLERANCE_PX;

test.beforeEach(async ({ page }) => {
  await page.goto("/dev?visual=public-law-toolbar", {
    waitUntil: "domcontentloaded",
  });
  await expect(
    page.locator('[data-slot="public-law-results-toolbar"]'),
  ).toHaveCount(BENCH_WIDTHS.length * 3);
});

for (const width of BENCH_WIDTHS) {
  test(`keeps the count and the controls together at ${width}px`, async ({
    page,
  }) => {
    const { controls, overflow, summary, toolbar } = await readGeometry(
      page,
      `public-law-toolbar:count:${width}`,
    );
    // Filters, sort, find, view and new column.
    expect(controls).toHaveLength(5);
    expect(overflow).toBeLessThanOrEqual(0);
    for (const control of controls) {
      expect(overlaps(summary, control)).toBe(false);
      expect(control.left).toBeGreaterThanOrEqual(toolbar.left - TOLERANCE_PX);
      expect(control.right).toBeLessThanOrEqual(toolbar.right + TOLERANCE_PX);
    }
    const controlsTop = Math.min(...controls.map(({ top }) => top));
    const controlsBottom = Math.max(...controls.map(({ bottom }) => bottom));
    expect(controlsBottom - controlsTop).toBeLessThanOrEqual(ONE_LINE_MAX_PX);
    if (width >= ONE_LINE_FROM_PX) {
      expect(toolbar.bottom - toolbar.top).toBeLessThanOrEqual(ONE_LINE_MAX_PX);
    }
  });

  test(`keeps every control inside the row beside a long find at ${width}px`, async ({
    page,
  }) => {
    const { controls, overflow, toolbar } = await readGeometry(
      page,
      `public-law-toolbar:find:${width}`,
    );
    // The find chip adds its own remove button.
    expect(controls).toHaveLength(6);
    expect(overflow).toBeLessThanOrEqual(0);
    for (const [index, control] of controls.entries()) {
      expect(control.left).toBeGreaterThanOrEqual(toolbar.left - TOLERANCE_PX);
      expect(control.right).toBeLessThanOrEqual(toolbar.right + TOLERANCE_PX);
      for (const other of controls.slice(index + 1)) {
        expect(overlaps(control, other)).toBe(false);
      }
    }
  });

  test(`stands a long note above the controls at ${width}px`, async ({
    page,
  }) => {
    const { controls, overflow, resultsLine, summary } = await readGeometry(
      page,
      `public-law-toolbar:note:${width}`,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    for (const control of controls) {
      expect(summary.bottom).toBeLessThanOrEqual(control.top + TOLERANCE_PX);
    }
    // TruncatedText shows the whole query on hover, focus or tap.
    expect(resultsLine).not.toBeNull();
    expect(resultsLine?.height).toBeLessThanOrEqual(
      (resultsLine?.lineHeight ?? 0) + TOLERANCE_PX,
    );
    expect(resultsLine?.textOverflow).toBe("ellipsis");
  });
}
