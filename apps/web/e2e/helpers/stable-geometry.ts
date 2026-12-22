import { expect, test as base } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { maxOf, minOf } from "@stll/collections";

const VIEWPORT = { width: 1440, height: 900 } as const;
const STABLE_GEOMETRY_TIMEOUT_MS = 10_000;
const EXPECTED_FONTS = [
  { font: '16px "DM Sans"', text: "Stella č" },
  { font: '16px "Noto Sans Arabic"', text: "العربية" },
] as const;
const MOTION_STYLE_ID = "stable-geometry-motion";

export const test = base.extend({
  deviceScaleFactor: 1,
  reducedMotion: "reduce",
  viewport: VIEWPORT,
});

export { expect };

type Rect = { x: number; y: number; width: number; height: number };

/** Wait for measured roots, their descendant boxes and text lines to settle. */
export const waitForStableGeometry = async (
  page: Page,
  measured: Locator | readonly Locator[],
  sampling: "animation-frames" | "driver-polls" = "animation-frames",
): Promise<void> => {
  const locators = "elementHandles" in measured ? [measured] : measured;
  await page.evaluate(
    async ({ fonts, styleId }) => {
      const loaded = await Promise.all(
        fonts.map(async ({ font, text }) => ({
          font,
          faces: await document.fonts.load(font, text),
        })),
      );
      await document.fonts.ready;
      const missing = loaded.filter(({ faces }) => faces.length === 0);
      if (missing.length > 0) {
        throw new Error(
          `Stable geometry requires bundled fonts: ${missing.map(({ font }) => font).join(", ")}`,
        );
      }
      if (document.querySelector(`#${styleId}`) === null) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent =
          "*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; transition-duration: 0s !important; transition-delay: 0s !important; }";
        document.head.append(style);
      }
    },
    { fonts: EXPECTED_FONTS, styleId: MOTION_STYLE_ID },
  );

  let previousSnapshot: string | undefined;
  let equalSamples = 0;
  await expect
    .poll(
      async () => {
        const results = await Promise.all(
          locators.map(
            async (locator) =>
              await locator.evaluateAll(async (stableElements, clock) => {
                if (stableElements.length === 0) {
                  return false;
                }
                // A just-started animation holds its first frame while it is
                // pending, so equal boxes prove nothing until every finite
                // animation that moves a measured box has ended.
                const moving = document.getAnimations().some((animation) => {
                  const target =
                    animation.effect instanceof KeyframeEffect
                      ? animation.effect.target
                      : null;
                  return (
                    target !== null &&
                    (animation.pending || animation.playState === "running") &&
                    animation.effect?.getComputedTiming().endTime !==
                      Number.POSITIVE_INFINITY &&
                    stableElements.some(
                      (element) =>
                        element.contains(target) || target.contains(element),
                    )
                  );
                });
                if (moving) {
                  return false;
                }
                const snapshot = () => {
                  const elements = new Set(
                    stableElements.flatMap((element) => [
                      element,
                      ...element.querySelectorAll("*"),
                    ]),
                  );
                  return [...elements].map((element) => {
                    const { x, y, width, height } =
                      element.getBoundingClientRect();
                    const textLines = [...element.childNodes].flatMap(
                      (node) => {
                        if (
                          node.nodeType !== Node.TEXT_NODE ||
                          !node.textContent?.trim()
                        ) {
                          return [];
                        }
                        const range = document.createRange();
                        range.selectNodeContents(node);
                        return [...range.getClientRects()].map((rect) => ({
                          x: rect.x,
                          y: rect.y,
                          width: rect.width,
                          height: rect.height,
                        }));
                      },
                    );
                    return {
                      connected: element.isConnected,
                      x,
                      y,
                      width,
                      height,
                      clientWidth: element.clientWidth,
                      clientHeight: element.clientHeight,
                      scrollWidth: element.scrollWidth,
                      scrollHeight: element.scrollHeight,
                      scrollLeft: element.scrollLeft,
                      scrollTop: element.scrollTop,
                      textLines,
                    };
                  });
                };
                const first = snapshot();
                // A JavaScript-disabled document never calls back on an animation frame.
                // The driver observes the same boxes and text lines across its polls.
                if (clock === "driver-polls") {
                  return first.every(({ connected }) => connected)
                    ? JSON.stringify(first)
                    : false;
                }
                await new Promise<void>((resolve) => {
                  requestAnimationFrame(() => resolve());
                });
                const second = snapshot();
                await new Promise<void>((resolve) => {
                  requestAnimationFrame(() => resolve());
                });
                const third = snapshot();
                return (
                  third.every(({ connected }) => connected) &&
                  JSON.stringify(first) === JSON.stringify(second) &&
                  JSON.stringify(second) === JSON.stringify(third)
                );
              }, sampling),
          ),
        );
        if (sampling === "animation-frames") {
          return results.every((result) => result === true);
        }
        if (results.some((result) => result === false)) {
          previousSnapshot = undefined;
          equalSamples = 0;
          return false;
        }
        const current = JSON.stringify(results);
        equalSamples = current === previousSnapshot ? equalSamples + 1 : 1;
        previousSnapshot = current;
        return equalSamples >= 3;
      },
      {
        message:
          "Expected stationary landmarks with matching boxes and text lines across three samples",
        timeout: STABLE_GEOMETRY_TIMEOUT_MS,
      },
    )
    .toBe(true);
};

/** Read a Playwright box only after its layout is stable. */
export const stableBoundingBox = async (
  page: Page,
  locator: Locator,
): Promise<Rect> => {
  await waitForStableGeometry(page, locator);
  const box = await locator.boundingBox();
  if (box === null) {
    throw new Error("Stable geometry target has no bounding box");
  }
  return box;
};

/** Assert a CSS-pixel measurement with a tolerance chosen at the call site. */
export const expectGeometry = (
  actualCssPx: number,
  expectedCssPx: number,
  toleranceCssPx: number,
): void => {
  expect(Math.abs(actualCssPx - expectedCssPx)).toBeLessThanOrEqual(
    toleranceCssPx,
  );
};

export const captureLandmarks = async (
  page: Page,
  landmarks: Readonly<Record<string, string>>,
) =>
  await page.evaluate(
    (selectors) =>
      Object.fromEntries(
        Object.entries(selectors).map(([name, selector]) => {
          const box = document.querySelector(selector)?.getBoundingClientRect();
          return [
            name,
            box === undefined
              ? null
              : {
                  top: box.top,
                  left: box.left,
                  width: box.width,
                  height: box.height,
                },
          ];
        }),
      ),
    landmarks,
  );

/** Widths every row and hierarchy invariant holds at: a phone and a desktop. */
export const ROW_VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 900 },
] as const;

type UniformRowOptions = {
  /** How the row is sampled until stable; `driver-polls` under a paused
   *  page clock. */
  sampling?: "animation-frames" | "driver-polls";
};

/** Metric drift allowed between items (font size, line height, height). */
const ROW_METRIC_TOLERANCE_PX = 1;
/** Drift allowed between visible gaps: text ink is measured, not boxes. */
const ROW_GAP_TOLERANCE_PX = 2;
/** How far a divider's centre may sit from its line's items' centre. */
const ROW_LINE_TOLERANCE_PX = 4;

/**
 * An `ActionRow` (`[data-ui-row]`, `@stll/ui/action-row`) sets every item it
 * holds alike: each item (`[data-ui-row-item]`) has the same font size, line
 * height, glyph box and height, and the visible gaps on one line are equal;
 * a divider sits centred between two items, never first or last on a line.
 * A visible gap runs between the ink of neighbours (an item's shown glyphs
 * and text, a divider's rule), not their boxes, so reserved or uneven inner
 * space reads as the uneven gap it looks like. Items of a nested row are that
 * row's to check.
 */
export const expectUniformRow = async (
  page: Page,
  row: Locator,
  { sampling = "animation-frames" }: UniformRowOptions = {},
): Promise<void> => {
  const tolerancePx = ROW_METRIC_TOLERANCE_PX;
  await waitForStableGeometry(page, row, sampling);
  const measured = await row.evaluate((root, lineTolerancePx) => {
    const own = (selector: string) =>
      [...root.querySelectorAll(selector)].filter(
        (element) =>
          element.parentElement?.closest("[data-ui-row]") === root &&
          element.getBoundingClientRect().width > 0,
      );
    const items = own("[data-ui-row-item]").map((element) => {
      const style = getComputedStyle(element);
      // Every glyph, a hidden swap glyph (Copy's check) included.
      const glyphs = [...element.querySelectorAll("svg")].map((glyph) => {
        const glyphStyle = getComputedStyle(glyph);
        return {
          height: Number.parseFloat(glyphStyle.height),
          width: Number.parseFloat(glyphStyle.width),
        };
      });
      return {
        fontSize: Number.parseFloat(style.fontSize),
        glyphs,
        height: element.getBoundingClientRect().height,
        lineHeight: Number.parseFloat(style.lineHeight),
      };
    });
    // Shown within the item: no faded swap glyph or label, no visually
    // hidden announcement (clipped to a pixel).
    const shown = (element: Element, item: Element) => {
      for (
        let current: Element | null = element;
        current !== null && current !== item.parentElement;
        current = current.parentElement
      ) {
        const style = getComputedStyle(current);
        const box = current.getBoundingClientRect();
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          Number.parseFloat(style.opacity) === 0 ||
          box.width <= 1 ||
          box.height <= 1
        ) {
          return false;
        }
      }
      return true;
    };
    const ink = (item: Element) => {
      const rects: DOMRect[] = [];
      const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (
          (node.textContent ?? "").trim() === "" ||
          parent === null ||
          !shown(parent, item)
        ) {
          continue;
        }
        // The words only: whitespace around them paints nothing.
        const text = node.textContent ?? "";
        const range = document.createRange();
        range.setStart(node, text.length - text.trimStart().length);
        range.setEnd(node, text.trimEnd().length);
        for (const rect of range.getClientRects()) {
          rects.push(rect);
        }
      }
      for (const glyph of item.querySelectorAll("svg")) {
        if (shown(glyph, item)) {
          rects.push(glyph.getBoundingClientRect());
        }
      }
      // A drawn border (an outline button) is ink too.
      const style = getComputedStyle(item);
      const border = (width: string, color: string) =>
        Number.parseFloat(width) > 0 &&
        color !== "transparent" &&
        !/^rgba\(.*,\s*0\)$/u.test(color);
      if (
        border(style.borderLeftWidth, style.borderLeftColor) ||
        border(style.borderRightWidth, style.borderRightColor)
      ) {
        rects.push(item.getBoundingClientRect());
      }
      return rects.filter((rect) => rect.width > 1 && rect.height > 1);
    };
    // A divider is a rule with no glyphs or text: its box is its ink.
    const dividers = own("[data-ui-row-divider]").map((element) => {
      const box = element.getBoundingClientRect();
      return {
        centre: box.top + box.height / 2,
        end: box.right,
        start: box.left,
      };
    });
    const spaced = own("[data-ui-row-item]").map((element) => {
      const box = element.getBoundingClientRect();
      const rects = ink(element);
      let start = Infinity;
      let end = -Infinity;
      for (const rect of rects) {
        start = Math.min(start, rect.left);
        end = Math.max(end, rect.right);
      }
      return {
        centre: box.top + box.height / 2,
        end,
        label: element.textContent.trim() || "|",
        painted: rects.length > 0,
        start,
      };
    });
    // A divided group draws its divider exactly when an item precedes it
    // on its line, on its inline-start side.
    const rtl = getComputedStyle(root).direction === "rtl";
    const divided = own("[data-ui-row-divided]").map((group) => {
      const box = group.getBoundingClientRect();
      const centre = box.top + box.height / 2;
      const preceded = own("[data-ui-row-item]").some((item) => {
        if (group.contains(item)) {
          return false;
        }
        const other = item.getBoundingClientRect();
        return (
          Math.abs(other.top + other.height / 2 - centre) <= lineTolerancePx &&
          (rtl ? other.left >= box.right - 1 : other.right <= box.left + 1)
        );
      });
      return {
        drawn: group.querySelector(":scope > [data-ui-row-divider]") !== null,
        label: group.textContent.trim(),
        preceded,
      };
    });
    return { dividers, divided, items, spaced };
  }, ROW_LINE_TOLERANCE_PX);
  const [first] = measured.items;
  if (first === undefined || measured.items.length < 2) {
    throw new Error("The row must hold at least two items to compare");
  }
  // An item that paints nothing has no visible edge to measure a gap from.
  expect(
    measured.spaced.filter((box) => !box.painted).map((box) => box.label),
  ).toEqual([]);
  for (const item of measured.items) {
    expect(Math.abs(item.fontSize - first.fontSize)).toBeLessThanOrEqual(
      tolerancePx,
    );
    expect(Math.abs(item.lineHeight - first.lineHeight)).toBeLessThanOrEqual(
      tolerancePx,
    );
    expect(Math.abs(item.height - first.height)).toBeLessThanOrEqual(
      tolerancePx,
    );
  }
  const glyphs = measured.items.flatMap((item) => item.glyphs);
  for (const glyph of glyphs) {
    expect(
      Math.abs(glyph.width - (glyphs.at(0)?.width ?? 0)),
    ).toBeLessThanOrEqual(tolerancePx);
    expect(
      Math.abs(glyph.height - (glyphs.at(0)?.height ?? 0)),
    ).toBeLessThanOrEqual(tolerancePx);
  }
  // A divider stands between two items on its line, centred in their gap: a
  // wrapped row never starts or ends a line with one.
  const misplaced = measured.dividers.flatMap((divider) => {
    const line = measured.spaced.filter(
      (box) => Math.abs(box.centre - divider.centre) <= ROW_LINE_TOLERANCE_PX,
    );
    const before = line
      .filter((box) => box.end <= divider.start + tolerancePx)
      .toSorted((a, b) => b.end - a.end)
      .at(0);
    const after = line
      .filter((box) => box.start >= divider.end - tolerancePx)
      .toSorted((a, b) => a.start - b.start)
      .at(0);
    if (before === undefined || after === undefined) {
      return [
        `a divider at x=${String(Math.round(divider.start))} sits at an edge of its line`,
      ];
    }
    const lead = divider.start - before.end;
    const trail = after.start - divider.end;
    return Math.abs(lead - trail) <= ROW_GAP_TOLERANCE_PX
      ? []
      : [
          `a divider between ${before.label} and ${after.label} is off centre: ${lead.toFixed(1)} / ${trail.toFixed(1)}`,
        ];
  });
  expect(misplaced).toEqual([]);
  expect(
    measured.divided.filter((group) => group.drawn !== group.preceded),
    "a divided group draws its divider exactly when an item precedes it on its line",
  ).toEqual([]);
  // Gaps are read per line, in visual order, so a wrapped row and a
  // right-to-left one are measured alike.
  const lines = new Map<
    number,
    { start: number; end: number; label: string }[]
  >();
  for (const box of measured.spaced) {
    const line = [...lines.keys()].find(
      (centre) => Math.abs(centre - box.centre) <= tolerancePx,
    );
    const key = line ?? box.centre;
    lines.set(key, [...(lines.get(key) ?? []), box]);
  }
  const gaps = [...lines.values()].flatMap((boxes) => {
    const ordered = boxes.toSorted((a, b) => a.start - b.start);
    return ordered.slice(1).map((box, index) => {
      const before = ordered.at(index);
      return {
        between: `${before?.label ?? ""} | ${box.label}`,
        px: Math.round((box.start - (before?.end ?? box.start)) * 10) / 10,
      };
    });
  });
  expect(gaps.length).toBeGreaterThan(0);
  const widths = gaps.map((gap) => gap.px);
  expect(
    minOf(widths) > 0 && maxOf(widths) - minOf(widths) <= ROW_GAP_TOLERANCE_PX,
    `visible gaps differ: ${JSON.stringify(gaps)}`,
  ).toBe(true);
};

/**
 * Secondary text reads a step below the primary text it follows: every
 * element each `secondary` locator matches (each must match at least one) has
 * a smaller font size than the first element `primary` matches.
 */
export const expectHierarchy = async (
  page: Page,
  { primary, secondary }: { primary: Locator; secondary: readonly Locator[] },
): Promise<void> => {
  await waitForStableGeometry(page, [
    primary.first(),
    ...secondary.map((locator) => locator.first()),
  ]);
  const primarySize = await primary
    .first()
    .evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).fontSize),
    );
  for (const locator of secondary) {
    const sizes = await locator.evaluateAll((elements) =>
      elements.map((element) =>
        Number.parseFloat(getComputedStyle(element).fontSize),
      ),
    );
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) {
      expect(size).toBeLessThan(primarySize);
    }
  }
};
