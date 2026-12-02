// The browser side runs in the page; the e2e tsconfig is node-only.
/// <reference lib="dom" />
import type { Locator } from "@playwright/test";
import { panic } from "better-result";

import { TOUCH_TARGET_REACH_PX } from "../lib/touch-target";

/** A tap on one control that another control took. */
export type TapCollision = {
  control: string;
  takenBy: string;
  at: "centre" | "start" | "end" | "top" | "bottom";
};

/**
 * An undersized control whose 24px spacing circle reaches a neighbour: twice
 * the distance from its centre to the neighbour's box or, for an undersized
 * neighbour, the distance between the two circles' centres if that is less.
 */
export type CrowdedTarget = {
  control: string;
  neighbour: string;
  spacingPx: number;
};

export type TapTargetReport = {
  collisions: TapCollision[];
  crowded: CrowdedTarget[];
};

/**
 * Taps every visible control inside `root` at its centre and just inside each
 * of its edges, and reports the taps another control's touch area takes from
 * outside that control's own box. A control's touch area reaches
 * `TOUCH_TARGET_REACH_PX` past its box, so a neighbour that touches it may
 * take the outermost pixels of its edge; the taps sit one pixel further in.
 * It also reports controls under 24px whose centres sit closer than 24px
 * (WCAG 2.5.8): such a control relies on its spacing for a finger's room.
 */
export const findTapCollisions = async (
  root: Locator,
): Promise<TapTargetReport> =>
  await root.evaluate((element, inset) => {
    const selector = [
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
      "[role='menuitem']",
      "[role='combobox']",
      "[role='radio']",
    ].join(",");
    const minTarget = 24;
    const describe = (control: Element) => {
      const box = control.getBoundingClientRect();
      const name = (
        control.getAttribute("aria-label") ??
        control.getAttribute("title") ??
        control.textContent ??
        ""
      )
        .trim()
        .replace(/\s+/gu, " ")
        .slice(0, 40);
      return `${control.tagName.toLowerCase()} "${name}" ${String(Math.round(box.width))}x${String(Math.round(box.height))}`;
    };
    const visible = (control: Element) => {
      const box = control.getBoundingClientRect();
      // A skip link and other screen-reader-only controls are 1px boxes.
      if (box.width < 4 || box.height < 4) {
        return false;
      }
      const style = getComputedStyle(control);
      if (style.visibility === "hidden" || style.pointerEvents === "none") {
        return false;
      }
      if (control.closest("[inert],[aria-hidden='true']") !== null) {
        return false;
      }
      return (
        box.bottom > 0 &&
        box.right > 0 &&
        box.top < window.innerHeight &&
        box.left < window.innerWidth
      );
    };
    const controls = [element, ...element.querySelectorAll(selector)].filter(
      (control) => control.matches(selector) && visible(control),
    );
    const collisions: {
      control: string;
      takenBy: string;
      at: "centre" | "start" | "end" | "top" | "bottom";
    }[] = [];
    for (const control of controls) {
      const box = control.getBoundingClientRect();
      const middleX = box.left + box.width / 2;
      const middleY = box.top + box.height / 2;
      const edge = inset + 1;
      const points: [
        "centre" | "start" | "end" | "top" | "bottom",
        number,
        number,
      ][] = [
        ["centre", middleX, middleY],
        ["start", box.left + edge, middleY],
        ["end", box.right - edge, middleY],
        ["top", middleX, box.top + edge],
        ["bottom", middleX, box.bottom - edge],
      ];
      for (const [at, x, y] of points) {
        if (
          x < 0 ||
          y < 0 ||
          x >= window.innerWidth ||
          y >= window.innerHeight
        ) {
          continue;
        }
        const taken = document.elementFromPoint(x, y)?.closest(selector);
        if (
          taken === null ||
          taken === undefined ||
          taken === control ||
          control.contains(taken) ||
          taken.contains(control)
        ) {
          continue;
        }
        // A control drawn over another (an action inside a tab) takes the
        // taps on its own face by design; only a touch area reaching past
        // its control's box is a collision.
        const takenBox = taken.getBoundingClientRect();
        if (
          x >= takenBox.left &&
          x <= takenBox.right &&
          y >= takenBox.top &&
          y <= takenBox.bottom
        ) {
          continue;
        }
        collisions.push({
          control: describe(control),
          takenBy: describe(taken),
          at,
        });
      }
    }
    const crowded: { control: string; neighbour: string; spacingPx: number }[] =
      [];
    for (const control of controls) {
      const box = control.getBoundingClientRect();
      if (box.width >= minTarget && box.height >= minTarget) {
        continue;
      }
      for (const neighbour of controls) {
        if (
          neighbour === control ||
          neighbour.contains(control) ||
          control.contains(neighbour)
        ) {
          continue;
        }
        // WCAG 2.5.8 spacing: a 24px circle on the undersized control's
        // centre must not reach a neighbour's box, nor the same circle on an
        // undersized neighbour.
        const other = neighbour.getBoundingClientRect();
        const centreX = box.left + box.width / 2;
        const centreY = box.top + box.height / 2;
        const otherSmall = other.width < minTarget || other.height < minTarget;
        const toBox = Math.hypot(
          Math.max(other.left - centreX, 0, centreX - other.right),
          Math.max(other.top - centreY, 0, centreY - other.bottom),
        );
        const toCentre = Math.hypot(
          centreX - (other.left + other.width / 2),
          centreY - (other.top + other.height / 2),
        );
        const distance = otherSmall ? Math.min(toBox * 2, toCentre) : toBox * 2;
        if (distance < minTarget) {
          crowded.push({
            control: describe(control),
            neighbour: describe(neighbour),
            spacingPx: Math.round(distance),
          });
        }
      }
    }
    return { collisions, crowded };
  }, TOUCH_TARGET_REACH_PX);

/**
 * Every control inside `root` keeps its own taps: no tap on a control's
 * centre or just inside its edges reaches another control, and a control
 * under 24px keeps its 24px spacing circle clear of its neighbours.
 */
export const expectDisjointTapTargets = async (
  root: Locator,
  label: string,
): Promise<void> => {
  const report = await findTapCollisions(root);
  // A plain error rather than Playwright's `expect`: the package ships this
  // module, and a runtime import of the test runner would ship with it.
  if (report.collisions.length > 0 || report.crowded.length > 0) {
    panic(
      `${label}: a control's tap reaches another control\n${JSON.stringify(report, null, 2)}`,
    );
  }
};
