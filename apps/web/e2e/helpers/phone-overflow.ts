// The e2e tsconfig is node-only; the measurement runs in the browser.
/// <reference lib="dom" />
import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { waitForFiniteAnimations } from "./phone-layout";

// The phone walk runs on a 375 px iPhone; common Android phones are 360 px
// wide. Each walked route is also measured at this width, and the page must
// not scroll sideways there either.
export const PHONE_OVERFLOW_WIDTH_PX = 360;

// Layout positions are fractional; a pixel of slack absorbs rounding.
const TOLERANCE_PX = 1;
// After the resize, the page width must hold still this long to be measured.
const RESIZE_STABLE_MS = 200;
const RESIZE_SETTLE_TIMEOUT_MS = 3000;

export const PHONE_OVERFLOW_BASELINE_RELATIVE =
  "apps/web/e2e/phone/phone-overflow-baseline.json";
const BASELINE_FILE = path.resolve(
  import.meta.dirname,
  "../phone/phone-overflow-baseline.json",
);

const BaselineSchema = v.object({ routes: v.array(v.string()) });

/**
 * Route templates that scrolled sideways at 360 px when this check was
 * introduced. A ratchet: entries are only ever removed.
 */
export const readPhoneOverflowBaseline = (
  text = readFileSync(BASELINE_FILE, "utf-8"),
): readonly string[] => v.parse(BaselineSchema, JSON.parse(text)).routes;

export type SidewaysOverflow = {
  viewportWidth: number;
  pageWidth: number;
  /** The element reaching furthest right, or null when none is found. */
  widest: {
    element: string;
    right: number;
    /** The nearest enclosing box that still fits the screen. */
    container: string;
    /** The outermost element that sticks out of `container`. */
    breaksOutAt: string;
  } | null;
};

/**
 * Measures whether the page scrolls sideways and names the element reaching
 * furthest right. Runs inside the page, so it is self-contained.
 */
const measureSidewaysOverflow = (): SidewaysOverflow => {
  const viewportWidth = window.innerWidth;
  const pageWidth = document.documentElement.scrollWidth;

  // A test id or id names an element on its own.
  const ownName = (element: Element) => {
    const testId =
      element instanceof HTMLElement ? element.dataset["testid"] : undefined;
    if (testId !== undefined) {
      return `[data-testid="${testId}"]`;
    }
    return element.id === ""
      ? null
      : `${element.tagName.toLowerCase()}#${element.id}`;
  };
  const label = (element: Element) => {
    const tag = element.tagName.toLowerCase();
    const slot =
      element instanceof HTMLElement ? element.dataset["slot"] : undefined;
    const classes = [...element.classList].slice(0, 4).join(".");
    const name = (
      element.getAttribute("aria-label") ??
      element.getAttribute("title") ??
      element.textContent
    )
      .replaceAll(/\s+/gu, " ")
      .trim()
      .slice(0, 40);
    return `${tag}${slot === undefined ? "" : `[data-slot="${slot}"]`}${classes === "" ? "" : `.${classes}`}${name === "" ? "" : ` "${name}"`}`;
  };
  // Anything without its own name also names the nearest ancestor that has
  // one, so the element can be found in the source.
  const describe = (element: Element) => {
    const own = ownName(element);
    if (own !== null) {
      return own;
    }
    const anchor = element.parentElement?.closest("[data-testid], [id]");
    const anchorName =
      anchor === null || anchor === undefined ? null : ownName(anchor);
    return anchorName === null
      ? label(element)
      : `${label(element)} inside ${anchorName}`;
  };

  // A box that clips or scrolls sideways keeps its content from widening the
  // page, and a fixed box never widens the page, even inside a transformed
  // ancestor (measured in Chromium). An
  // absolutely positioned box escapes every clip below its containing block.
  // The body's own overflow belongs to the screen, so it holds nothing.
  const holdsContent = new Map<Element, boolean>();
  const depths = new Map<Element, number>();
  // An absolute box's containing block is its nearest positioned,
  // transformed, filtered, contained or about-to-be-transformed
  // (will-change) ancestor.
  const isContainingBlock = (style: CSSStyleDeclaration) =>
    style.position !== "static" ||
    style.transform !== "none" ||
    style.translate !== "none" ||
    style.rotate !== "none" ||
    style.scale !== "none" ||
    style.perspective !== "none" ||
    style.filter !== "none" ||
    style.backdropFilter !== "none" ||
    style.containerType !== "normal" ||
    /\b(?:layout|paint|strict|content)\b/u.test(style.contain) ||
    style.willChange
      .split(",")
      .some((property) =>
        [
          "transform",
          "translate",
          "rotate",
          "scale",
          "perspective",
          "filter",
          "backdrop-filter",
          "contain",
        ].includes(property.trim()),
      );
  const containingBlock = (element: Element) => {
    for (
      let current = element.parentElement;
      current !== null && current !== document.body;
      current = current.parentElement
    ) {
      if (isContainingBlock(getComputedStyle(current))) {
        return current;
      }
    }
    return null;
  };
  let widest: { element: Element; right: number; depth: number } | null = null;
  for (const element of [
    document.body,
    ...document.body.querySelectorAll("*"),
  ]) {
    const style = getComputedStyle(element);
    const parent = element === document.body ? null : element.parentElement;
    const holder =
      style.position === "absolute" ? containingBlock(element) : parent;
    const held = holder === null ? false : (holdsContent.get(holder) ?? false);
    // Overflow does not apply to inline boxes.
    const clips =
      element !== document.body &&
      style.overflowX !== "visible" &&
      style.display !== "inline" &&
      style.display !== "contents";
    const depth = parent === null ? 0 : (depths.get(parent) ?? 0) + 1;
    depths.set(element, depth);
    holdsContent.set(
      element,
      element !== document.body &&
        (held || clips || style.position === "fixed"),
    );
    if (held || style.position === "fixed" || style.display === "none") {
      continue;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && element.scrollWidth === 0) {
      continue;
    }
    // Content that runs past a box it does not clip (an unbreakable word, a
    // fixed-width child) counts at its own extent. scrollWidth is in layout
    // pixels, the rect is transformed: scale one to the other.
    const layoutWidth =
      element instanceof HTMLElement ? element.offsetWidth : rect.width;
    const scale = layoutWidth > 0 ? rect.width / layoutWidth : 1;
    const contentRight = clips
      ? rect.right
      : rect.left + (element.clientLeft + element.scrollWidth) * scale;
    const right = Math.max(rect.right, contentRight) + window.scrollX;
    // Ancestors stretched by a wide child reach as far as it does; the
    // deepest element at that edge is the one to fix.
    if (
      widest === null ||
      right > widest.right + 0.5 ||
      (right >= widest.right - 0.5 && depth > widest.depth)
    ) {
      widest = { element, right, depth };
    }
  }
  if (widest === null || widest.right <= viewportWidth + 1) {
    return { viewportWidth, pageWidth, widest: null };
  }

  let breaksOutAt: Element = widest.element;
  let container: Element = document.body;
  for (
    let current = widest.element.parentElement;
    current !== null && current !== document.body;
    current = current.parentElement
  ) {
    if (
      current.getBoundingClientRect().right + window.scrollX <=
      viewportWidth + 1
    ) {
      container = current;
      break;
    }
    breaksOutAt = current;
  }
  return {
    viewportWidth,
    pageWidth,
    widest: {
      element: describe(widest.element),
      right: Math.round(widest.right),
      container: describe(container),
      breaksOutAt: describe(breaksOutAt),
    },
  };
};

/**
 * Narrows the page to `width` and measures its sideways overflow there. The
 * caller keeps no layout from before: the page stays at the new width.
 */
export const measureSidewaysOverflowAt = async (
  page: Page,
  width: number,
): Promise<SidewaysOverflow> => {
  const { height } =
    page.viewportSize() ?? panic("the phone project sets a viewport");
  await page.setViewportSize({ width, height });
  await page.waitForFunction(
    (expected) => window.innerWidth === expected,
    width,
    { timeout: 5000 },
  );
  // Resize observers, media queries and debounced resize handlers re-render
  // over the next frames: wait until the page width holds still.
  await page.evaluate(
    async ({ stableMs, timeoutMs }) =>
      await new Promise<void>((resolve, reject) => {
        const start = performance.now();
        let pageWidth = document.documentElement.scrollWidth;
        let since = start;
        const frame = (now: number) => {
          const current = document.documentElement.scrollWidth;
          if (current !== pageWidth) {
            pageWidth = current;
            since = now;
          }
          if (now - since >= stableMs) {
            resolve();
            return;
          }
          if (now - start >= timeoutMs) {
            reject(
              new Error(
                `the page width kept changing for ${timeoutMs} ms after the resize; find what re-renders it on every frame`,
              ),
            );
            return;
          }
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      }),
    { stableMs: RESIZE_STABLE_MS, timeoutMs: RESIZE_SETTLE_TIMEOUT_MS },
  );
  await waitForFiniteAnimations(page);
  return await page.evaluate(measureSidewaysOverflow);
};

export const overflows = ({ pageWidth, viewportWidth }: SidewaysOverflow) =>
  pageWidth > viewportWidth + TOLERANCE_PX;

/**
 * The failure for one route against the baseline, or null when it holds:
 * a route outside the baseline must fit, and a baselined route that fits now
 * must leave the baseline.
 */
export const phoneOverflowFailure = ({
  route,
  overflow,
  baselined,
}: {
  route: string;
  overflow: SidewaysOverflow;
  baselined: boolean;
}): string | null => {
  const { pageWidth, viewportWidth, widest } = overflow;
  if (!overflows(overflow)) {
    return baselined
      ? `route ${route} no longer scrolls sideways at ${viewportWidth} px. Remove "${route}" from ${PHONE_OVERFLOW_BASELINE_RELATIVE} so it stays fixed.`
      : null;
  }
  if (baselined) {
    return null;
  }
  const culprit =
    widest === null
      ? "no single element was found reaching past the screen (look for a transform, a negative margin or a pseudo-element)"
      : [
          `widest element: ${widest.element}, right edge at ${widest.right} px`,
          widest.breaksOutAt === widest.element
            ? `it sticks out of ${widest.container}`
            : `it sticks out of ${widest.container} through ${widest.breaksOutAt}`,
        ].join("; ");
  return [
    `route ${route} overflows by ${pageWidth - viewportWidth} px at ${viewportWidth} px wide, so the page scrolls sideways on a phone.`,
    `${culprit}.`,
    "Fix the layout so it fits: let the element shrink or wrap (min-w-0 on flex and grid children, flex-wrap, break-words, max-w-full), or, only if the content is intentionally wider than the screen (a wide table, a document page), give it its own overflow-x-auto scroller so the page itself stays within the screen.",
    `Do not add the route to ${PHONE_OVERFLOW_BASELINE_RELATIVE}: it lists only routes that overflowed when this check was introduced, and only shrinks.`,
  ].join("\n");
};
