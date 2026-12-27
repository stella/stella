// The e2e tsconfig is node-only; the collector runs in the browser.
/// <reference lib="dom" />
import type { Page } from "@playwright/test";

import { SIDEWAYS_SCROLLER_ATTRIBUTE } from "@stll/ui/sideways-scroller";

import { VIEWPORT_CONTENT } from "../../src/routes/-root-head";

/**
 * Loads fixture markup as a document shaped like the app's: standards mode
 * and the app's viewport, so the phone lays it out at screen width. Without
 * that viewport a phone browser lays the page out at desktop width and zooms
 * it out to fit the screen.
 */
export const setPhoneContent = async (page: Page, body: string) => {
  // safe-html: test fixture markup, wrapped in a static document shell.
  await page.setContent(
    `<!doctype html><html><head><meta name="viewport" content="${VIEWPORT_CONTENT}"></head><body>${body}</body></html>`,
  );
};

/**
 * Layout rules every page must keep on a phone, as readable problem lines.
 *
 * - The page is laid out at screen width, not zoomed out to fit it.
 * - The page never scrolls sideways.
 * - No box inside it scrolls sideways either: a sheet, dialog or panel whose
 *   content is wider than the box means something refused to wrap. A
 *   vertical scroller that hides that overflow cuts the content off instead,
 *   which is the same fault. A box built to scroll sideways (a table, a chip
 *   row, a board) says so: an `overflow-x-auto`/`overflow-x-scroll` class
 *   names that axis alone, and anything else carries `data-scrolls-sideways`
 *   (`@stll/ui/sideways-scroller`). Code blocks and form fields scroll their
 *   own text and are exempt.
 * - No control is cut off: when a control runs past the edge of a box that
 *   clips it (or past the screen), that box must scroll so it can be reached.
 * - Touch targets are at least 24×24 px (WCAG 2.5.8), counting the hit area a
 *   pseudo-element adds, unless nothing else is within reach of them.
 * - No control is invisible until hovered: a touch screen has no hover.
 * - The surface at the bottom edge has the page's background colour, which
 *   Safari extends under its floating toolbar.
 *
 * Runs inside the page, so it is self-contained: nothing from this module is
 * in scope there.
 */
const collectPhoneLayoutProblems = (
  sidewaysScrollerAttribute: string | null,
): string[] | false => {
  // A lazy scene can mount between two Playwright calls. Check and measure
  // in the same frame so a delayed entrance never looks like a hidden button.
  if (
    document
      .getAnimations()
      .some(
        (animation) =>
          animation.playState === "running" &&
          animation.effect?.getComputedTiming().iterations !== Infinity,
      )
  ) {
    return false;
  }
  if (sidewaysScrollerAttribute === null) {
    return [];
  }

  // Layout positions are fractional under zoom; a pixel of slack absorbs it.
  const tolerance = 1;
  const minTarget = 24;
  const listedPerRule = 8;
  const interactiveSelector = [
    "a[href]",
    "button",
    "input:not([type='hidden'])",
    "select",
    "textarea",
    "summary",
    "[role='button']",
    "[role='link']",
    "[role='tab']",
    "[role='checkbox']",
    "[role='switch']",
    "[role='radio']",
    "[role='menuitem']",
    "[role='combobox']",
  ].join(",");

  const describe = (element: Element) => {
    const tag = element.tagName.toLowerCase();
    const slot =
      element instanceof HTMLElement ? element.dataset["slot"] : undefined;
    const name = (
      element.getAttribute("aria-label") ??
      element.getAttribute("title") ??
      element.textContent
    )
      .replaceAll(/\s+/gu, " ")
      .trim()
      .slice(0, 40);
    return `${tag}${slot === undefined ? "" : `[data-slot=${slot}]`}${name === "" ? "" : ` "${name}"`}`;
  };
  const effectiveOpacity = (element: Element) => {
    let opacity = 1;
    for (
      let current: Element | null = element;
      current !== null;
      current = current.parentElement
    ) {
      opacity *= Number.parseFloat(getComputedStyle(current).opacity);
    }
    return opacity;
  };
  const isScrollable = (overflow: string) =>
    overflow === "auto" || overflow === "scroll";
  type ReachablePositions = { min: number; max: number };
  type ClipReachabilityOptions = {
    positions: ReachablePositions;
    min: number;
    max: number;
    scroll: { offset: number; min: number; max: number };
  };
  // Track possible control start positions, including movement through inner
  // scrollers. Every outer clip must still leave room for the whole control.
  const clipReachability = ({
    positions,
    min,
    max,
    scroll,
  }: ClipReachabilityOptions) => ({
    min: Math.max(positions.min + scroll.offset - scroll.max, min - tolerance),
    max: Math.min(positions.max + scroll.offset - scroll.min, max + tolerance),
  });
  const stationaryScroll = { offset: 0, min: 0, max: 0 };
  const containingBlockProperties = [
    "transform",
    "translate",
    "rotate",
    "scale",
    "perspective",
    "filter",
    "backdrop-filter",
  ];
  const containingBlockWillChange = new Set([
    ...containingBlockProperties,
    "contain",
    "transform-style",
    "content-visibility",
  ]);
  const establishesFixedContainingBlock = (element: Element) => {
    const style = getComputedStyle(element);
    return (
      containingBlockProperties.some((property) => {
        // A filter on the document root does not change fixed positioning.
        if (property === "filter" && element === document.documentElement) {
          return false;
        }
        const value = style.getPropertyValue(property);
        return value !== "" && value !== "none";
      }) ||
      style.transformStyle === "preserve-3d" ||
      style.contain
        .split(/\s+/u)
        .some((value) =>
          ["layout", "paint", "strict", "content"].includes(value),
        ) ||
      style.contentVisibility === "auto" ||
      style.contentVisibility === "hidden" ||
      style.willChange
        .split(",")
        .some((value) => containingBlockWillChange.has(value.trim()))
    );
  };
  // The viewport takes the root element's overflow, or the body's when the
  // root's is visible in both axes; only then does the body stop clipping as
  // a box of its own. A visible viewport scrolls; clip there acts as hidden.
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = getComputedStyle(document.body);
  const rootPropagates =
    rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible";
  const viewportStyle = rootPropagates ? bodyStyle : rootStyle;
  const viewportScrollsY =
    viewportStyle.overflowY !== "hidden" && viewportStyle.overflowY !== "clip";
  const clipsAsBox = (box: Element) =>
    box !== document.documentElement &&
    !(box === document.body && rootPropagates);
  const clippingAncestors = (element: Element) => {
    const ancestors: Element[] = [];
    for (let current = element; ;) {
      let parent = current.parentElement;
      if (getComputedStyle(current).position === "fixed") {
        // A fixed box escapes intervening overflow clips until its containing
        // block; a fixed ancestor's descendants follow the same boundary.
        while (parent !== null && !establishesFixedContainingBlock(parent)) {
          parent = parent.parentElement;
        }
        if (parent === null) {
          return { ancestors, root: "viewport" } as const;
        }
      }
      if (parent === null) {
        return { ancestors, root: "document" } as const;
      }
      if (clipsAsBox(parent)) {
        ancestors.push(parent);
      }
      current = parent;
    }
  };
  // The area a clipping box shows its content in (its padding box), on each
  // axis it clips; null when it clips neither.
  const clipBox = (box: Element) => {
    const style = getComputedStyle(box);
    const clipsX = style.overflowX !== "visible";
    const clipsY = style.overflowY !== "visible";
    if (!clipsX && !clipsY) {
      return null;
    }
    const boxRect = box.getBoundingClientRect();
    const left = boxRect.left + box.clientLeft;
    const top = boxRect.top + box.clientTop;
    return {
      left: clipsX ? left : -Infinity,
      right: clipsX ? left + box.clientWidth : Infinity,
      top: clipsY ? top : -Infinity,
      bottom: clipsY ? top + box.clientHeight : Infinity,
    };
  };
  // Buttons widen their hit area on touch with an absolutely positioned
  // pseudo-element; the target is whichever is larger.
  const targetSize = (element: Element, rect: DOMRect) => {
    let width = rect.width;
    let height = rect.height;
    for (const pseudo of ["::before", "::after"]) {
      const style = getComputedStyle(element, pseudo);
      if (
        style.content === "none" ||
        style.position !== "absolute" ||
        style.pointerEvents === "none"
      ) {
        continue;
      }
      width = Math.max(
        width,
        Number.parseFloat(style.width) || 0,
        Number.parseFloat(style.minWidth) || 0,
      );
      height = Math.max(
        height,
        Number.parseFloat(style.height) || 0,
        Number.parseFloat(style.minHeight) || 0,
      );
    }
    return { width, height };
  };

  const controls = [...document.querySelectorAll(interactiveSelector)].flatMap(
    (element) => {
      const rect = element.getBoundingClientRect();
      // One-pixel boxes are visually hidden on purpose (sr-only, native
      // inputs behind a styled control).
      if (rect.width <= 1 || rect.height <= 1) {
        return [];
      }
      // A closed disclosure keeps its content as `hidden="until-found"`,
      // which the browser does not render until find-in-page opens it.
      if (element.closest("[aria-hidden='true'],[inert],[hidden]") !== null) {
        return [];
      }
      // Inherited visibility hides a whole region (for example a closed menu).
      // A control hidden on its own still needs the hover-only check.
      const visibility = getComputedStyle(element).visibility;
      if (
        visibility !== "visible" &&
        element.parentElement !== null &&
        getComputedStyle(element.parentElement).visibility !== "visible"
      ) {
        return [];
      }
      return [
        {
          element,
          rect,
          opacity: effectiveOpacity(element),
          visibility,
        },
      ];
    },
  );

  // Every other rule measures in the page's own layout, which only matches the
  // screen at scale 1; zoomed out, scroll offsets also round to device pixels.
  const zoomed: string[] = [];
  const scale = window.visualViewport?.scale ?? 1;
  if (Math.abs(scale - 1) > 0.01) {
    zoomed.push(
      `page is laid out ${window.innerWidth}px wide and shown at ${Math.round(scale * 100)}% to fit the screen; declare a width=device-width viewport`,
    );
  }

  const sideways: string[] = [];
  const pageWidth = document.documentElement.scrollWidth;
  if (pageWidth > window.innerWidth + tolerance) {
    sideways.push(
      `page is ${pageWidth}px wide on a ${window.innerWidth}px screen, so it scrolls sideways`,
    );
  }

  // Every box that scrolls, in either axis, and holds content wider than
  // itself. A box that clips without scrolling (an ellipsis, a line clamp, a
  // cropped avatar) truncates on purpose and is left alone, and so is one
  // built to scroll sideways: it carries the attribute, or declares that axis
  // alone with its class (computed styles cannot tell `overflow-x-auto` from
  // `overflow-auto`).
  const scrollsSidewaysByDesign = (box: HTMLElement) =>
    box.matches(
      `[${sidewaysScrollerAttribute}],pre,input,textarea,select,[contenteditable='true']`,
    ) ||
    [...box.classList].some((name) =>
      /^overflow-x-(?:auto|scroll)$/u.test(name),
    );
  const sidewaysBoxes: string[] = [];
  for (const box of document.body.querySelectorAll("*")) {
    if (
      !(box instanceof HTMLElement) ||
      !clipsAsBox(box) ||
      box.scrollWidth <= box.clientWidth + tolerance ||
      scrollsSidewaysByDesign(box)
    ) {
      continue;
    }
    const style = getComputedStyle(box);
    const scrollsX = isScrollable(style.overflowX);
    if (!scrollsX && !isScrollable(style.overflowY)) {
      continue;
    }
    // Name what sticks out furthest past the box's inline end, so the line
    // points at the element that refused to wrap rather than at the box.
    // Pseudo-elements have no box to measure: when no element sticks out,
    // a `::before`/`::after` layer (a touch hit area) does.
    const boxRect = box.getBoundingClientRect();
    const rtl = style.direction === "rtl";
    let widest: Element | null = null;
    let furthest = tolerance;
    for (const child of box.querySelectorAll("*")) {
      const childRect = child.getBoundingClientRect();
      const overhang = rtl
        ? boxRect.left - childRect.left
        : childRect.right - boxRect.right;
      if (childRect.width > 0 && overhang >= furthest) {
        furthest = overhang;
        widest = child;
      }
    }
    sidewaysBoxes.push(
      `${describe(box)} holds ${box.scrollWidth}px of content in ${box.clientWidth}px, so it ${scrollsX ? "scrolls sideways" : "cuts it off at the side"}; ${widest === null ? "a ::before or ::after layer reaches past its edge" : `widest: ${describe(widest)}`}`,
    );
  }

  const clippingProblem = (element: Element, rect: DOMRect) => {
    let positionsX = { min: rect.left, max: rect.left };
    let positionsY = { min: rect.top, max: rect.top };
    const { ancestors, root } = clippingAncestors(element);
    let problem: string | null = null;
    for (const box of ancestors) {
      if (problem !== null) {
        break;
      }
      const style = getComputedStyle(box);
      const boxRect = box.getBoundingClientRect();
      if (style.overflowX !== "visible") {
        const range = box.scrollWidth - box.clientWidth;
        const rtl = style.direction === "rtl";
        const start = boxRect.left + box.clientLeft;
        positionsX = clipReachability({
          positions: positionsX,
          min: start,
          max: start + box.clientWidth - rect.width,
          scroll: isScrollable(style.overflowX)
            ? {
                offset: box.scrollLeft,
                min: rtl ? -range : 0,
                max: rtl ? 0 : range,
              }
            : stationaryScroll,
        });
        if (positionsX.min > positionsX.max) {
          problem = `${describe(element)} is cut off at the side of ${describe(box)}`;
        }
      }
      if (style.overflowY !== "visible" && problem === null) {
        const start = boxRect.top + box.clientTop;
        positionsY = clipReachability({
          positions: positionsY,
          min: start,
          max: start + box.clientHeight - rect.height,
          scroll: isScrollable(style.overflowY)
            ? {
                offset: box.scrollTop,
                min: 0,
                max: box.scrollHeight - box.clientHeight,
              }
            : stationaryScroll,
        });
        if (positionsY.min > positionsY.max) {
          problem = `${describe(element)} is cut off at the top or bottom of ${describe(box)}`;
        }
      }
    }
    positionsX = clipReachability({
      positions: positionsX,
      min: 0,
      max: window.innerWidth - rect.width,
      scroll: stationaryScroll,
    });
    if (problem === null && positionsX.min > positionsX.max) {
      problem = `${describe(element)} runs past the side of the screen`;
    }
    positionsY = clipReachability({
      positions: positionsY,
      min: 0,
      max: window.innerHeight - rect.height,
      scroll:
        root === "viewport" || !viewportScrollsY
          ? stationaryScroll
          : {
              offset: window.scrollY,
              min: 0,
              max:
                Math.max(
                  (document.scrollingElement ?? document.documentElement)
                    .scrollHeight,
                  window.innerHeight,
                ) - window.innerHeight,
            },
    });
    if (problem === null && positionsY.min > positionsY.max) {
      problem =
        root === "viewport"
          ? `${describe(element)} sits in a fixed layer past the top or bottom of the screen`
          : `${describe(element)} sits past the top or bottom of a non-scrollable page`;
    }
    return problem;
  };
  const checkedControls = controls.map((control) => ({
    ...control,
    clippingProblem: clippingProblem(control.element, control.rect),
  }));
  const cutOff = checkedControls.flatMap(
    ({ opacity, visibility, clippingProblem: problem }) =>
      opacity === 0 || visibility !== "visible" || problem === null
        ? []
        : [problem],
  );

  const sized = controls
    .filter(
      ({ element, opacity, visibility }) =>
        opacity > 0 &&
        visibility === "visible" &&
        // Links inside running text are exempt from the target size rule.
        !(
          element.tagName === "A" &&
          getComputedStyle(element).display === "inline"
        ),
    )
    .map((control) => ({
      ...control,
      size: targetSize(control.element, control.rect),
      clippedBy: clippingAncestors(control.element).ancestors.flatMap((box) => {
        const clip = clipBox(box);
        return clip === null ? [] : [{ box, clip }];
      }),
    }));
  // Two controls are only beside each other where both show at once. A box
  // that clips them both scrolls them together, so it is left out; one that
  // clips only one of them hides whatever of it lies past its edge (a list
  // row scrolled out of view is not next to what sits under the list).
  const shownBeside = (
    control: (typeof sized)[number],
    other: (typeof sized)[number],
  ) => {
    let { left, top, right, bottom } = control.rect;
    for (const { box, clip } of control.clippedBy) {
      if (other.clippedBy.some((shared) => shared.box === box)) {
        continue;
      }
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
    return left < right && top < bottom
      ? { left, top, right, bottom, width: right - left, height: bottom - top }
      : null;
  };
  const small: string[] = [];
  for (const target of sized) {
    const { width, height } = target.size;
    if (width >= minTarget && height >= minTarget) {
      continue;
    }
    // WCAG spacing exception: a small target passes when a 24px circle on its
    // centre touches neither another target nor another small target's circle.
    const crowdedBy = sized.find((other) => {
      if (
        other === target ||
        other.element.contains(target.element) ||
        target.element.contains(other.element)
      ) {
        return false;
      }
      const shown = shownBeside(target, other);
      const otherShown = shownBeside(other, target);
      if (shown === null || otherShown === null) {
        return false;
      }
      const centerX = shown.left + shown.width / 2;
      const centerY = shown.top + shown.height / 2;
      const nearestX = Math.max(
        otherShown.left,
        Math.min(centerX, otherShown.right),
      );
      const nearestY = Math.max(
        otherShown.top,
        Math.min(centerY, otherShown.bottom),
      );
      if (Math.hypot(centerX - nearestX, centerY - nearestY) < minTarget / 2) {
        return true;
      }
      if (other.size.width >= minTarget && other.size.height >= minTarget) {
        return false;
      }
      const otherCenterX = otherShown.left + otherShown.width / 2;
      const otherCenterY = otherShown.top + otherShown.height / 2;
      return (
        Math.hypot(centerX - otherCenterX, centerY - otherCenterY) < minTarget
      );
    });
    if (crowdedBy !== undefined) {
      small.push(
        `${describe(target.element)} is a ${Math.round(width)}×${Math.round(height)}px target next to ${describe(crowdedBy.element)}`,
      );
    }
  }

  const hasVisibleProxy = (element: Element, rect: DOMRect) => {
    if (
      !(element instanceof HTMLInputElement) &&
      !(element instanceof HTMLSelectElement) &&
      !(element instanceof HTMLTextAreaElement)
    ) {
      return false;
    }
    const visible = (proxy: Element) => {
      const style = getComputedStyle(proxy);
      const proxyRect = proxy.getBoundingClientRect();
      return (
        style.visibility === "visible" &&
        effectiveOpacity(proxy) > 0.05 &&
        proxyRect.width > 1 &&
        proxyRect.height > 1 &&
        clippingProblem(proxy, proxyRect) === null &&
        (proxy.textContent.trim() !== "" ||
          style.backgroundImage !== "none" ||
          (style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
            style.backgroundColor !== "transparent") ||
          proxy.matches("img,svg,canvas,video") ||
          proxy.querySelector("img,svg,canvas,video") !== null)
      );
    };
    // A visible associated label can activate a transparent field even when
    // it is beside it; an unrelated label cannot stand in for that field.
    if ([...(element.labels ?? [])].some(visible)) {
      return true;
    }
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    // Painted siblings may use pointer-events:none so the native field above
    // them receives the tap; hit testing alone omits those visual proxies.
    const proxies = new Set([
      ...document.elementsFromPoint(centerX, centerY),
      ...(element.parentElement?.children ?? []),
    ]);
    return [...proxies].some((proxy) => {
      const proxyRect = proxy.getBoundingClientRect();
      return (
        proxy !== element &&
        !proxy.contains(element) &&
        centerX >= proxyRect.left &&
        centerX <= proxyRect.right &&
        centerY >= proxyRect.top &&
        centerY <= proxyRect.bottom &&
        visible(proxy)
      );
    });
  };
  const hoverOnly: string[] = [];
  for (const {
    element,
    rect,
    opacity,
    visibility,
    clippingProblem: problem,
  } of checkedControls) {
    if (
      visibility === "visible" &&
      (opacity > 0.05 || hasVisibleProxy(element, rect))
    ) {
      continue;
    }
    if (problem !== null) {
      continue;
    }
    hoverOnly.push(`${describe(element)} is invisible until hovered`);
  }

  // Safari on a phone paints the strip under its floating toolbar, below the
  // page, in the page's own background colour. A surface that meets the
  // bottom edge in another colour therefore ends in a hard line there.
  const bottomEdge: string[] = [];
  const swatch = document
    .createElement("canvas")
    .getContext("2d", { willReadFrequently: true });
  // Computed colours come back as rgb(), rgba() or color(srgb …); painting
  // one pixel resolves every form to the same bytes.
  const rgba = (color: string) => {
    if (swatch === null) {
      return null;
    }
    swatch.clearRect(0, 0, 1, 1);
    swatch.fillStyle = color;
    swatch.fillRect(0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0, alpha = 0] = swatch.getImageData(
      0,
      0,
      1,
      1,
    ).data;
    return { red, green, blue, alpha };
  };
  const rootColor = getComputedStyle(document.documentElement).backgroundColor;
  // The root's background paints the canvas; without one, the body's does.
  const canvasColor = rgba(
    rgba(rootColor)?.alpha === 0
      ? getComputedStyle(document.body).backgroundColor
      : rootColor,
  );
  if (canvasColor?.alpha === 255) {
    // The outermost columns: the composer stack's controls may sit on the
    // bottom edge in the middle, the surface they float over reaches the sides.
    for (const x of [1, window.innerWidth - 2]) {
      const surface = document
        .elementsFromPoint(x, window.innerHeight - 1)
        .find(
          (element) =>
            element !== document.documentElement &&
            element !== document.body &&
            rgba(getComputedStyle(element).backgroundColor)?.alpha === 255,
        );
      // A dialog over the page is the page's own business while it is open.
      const onPage =
        surface?.closest("[role='dialog'],[role='alertdialog']") === null;
      if (!onPage) {
        continue;
      }
      const color = rgba(getComputedStyle(surface).backgroundColor);
      if (
        color !== null &&
        (Math.abs(color.red - canvasColor.red) > 1 ||
          Math.abs(color.green - canvasColor.green) > 1 ||
          Math.abs(color.blue - canvasColor.blue) > 1)
      ) {
        bottomEdge.push(
          `${describe(surface)} meets the bottom edge in rgb(${color.red} ${color.green} ${color.blue}) over a page background of rgb(${canvasColor.red} ${canvasColor.green} ${canvasColor.blue})`,
        );
      }
    }
  }

  const summarize = (rule: string, lines: string[]) => {
    const unique = [...new Set(lines)];
    if (unique.length === 0) {
      return [];
    }
    const listed = unique.slice(0, listedPerRule);
    const more = unique.length - listed.length;
    return [
      `${rule}:`,
      ...listed.map((line) => `  ${line}`),
      ...(more > 0 ? [`  …and ${more} more`] : []),
    ];
  };
  return [
    ...summarize("zoomed-out layout", zoomed),
    ...summarize("sideways scroll", sideways),
    ...summarize("boxes scrolling sideways", sidewaysBoxes),
    ...summarize("cut-off controls", cutOff),
    ...summarize("small touch targets", small),
    ...summarize("hover-only controls", hoverOnly),
    ...summarize("bottom edge off the page background", bottomEdge),
  ];
};

/**
 * A sheet or panel still sliding in is not its final layout: resolves once
 * every finite animation has finished. Spinners and other endless loops never
 * finish and are left to run.
 */
export const waitForFiniteAnimations = async (page: Page) => {
  const ready = await page.waitForFunction(collectPhoneLayoutProblems, null);
  await ready.dispose();
};

export const findPhoneLayoutProblems = async (
  page: Page,
): Promise<string[]> => {
  const result = await page.waitForFunction(
    collectPhoneLayoutProblems,
    SIDEWAYS_SCROLLER_ATTRIBUTE,
  );
  try {
    const problems = await result.jsonValue();
    if (problems === false) {
      throw new Error("Phone layout measurement did not settle");
    }
    return problems;
  } finally {
    await result.dispose();
  }
};
