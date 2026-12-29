import { expect } from "@playwright/test";
import type { Locator } from "@playwright/test";
import { panic } from "better-result";

export const measureGroupRow = async (container: Locator) => {
  const row = container.locator("[data-clip-group-form]");
  await expect(row.getByRole("textbox")).toBeFocused();
  const result = await row.evaluate(async (element) => {
    await document.fonts.ready;
    await Promise.all(
      (element.closest('[role="dialog"]') ?? element)
        .getAnimations({ subtree: true })
        .filter(
          (animation) => animation.effect?.getTiming().iterations !== Infinity,
        )
        .map(async (animation) => await animation.finished),
    );
    const input = element.querySelector("input");
    const context = document.createElement("canvas").getContext("2d");
    if (!input || !context) {
      return null;
    }
    const style = getComputedStyle(input);
    context.font = [style.fontWeight, style.fontSize, style.fontFamily].join(
      " ",
    );
    const needed = context.measureText(input.placeholder).width;
    const available =
      input.getBoundingClientRect().width -
      Number.parseFloat(style.borderLeftWidth) -
      Number.parseFloat(style.borderRightWidth) -
      Number.parseFloat(style.paddingLeft) -
      Number.parseFloat(style.paddingRight);
    const boxes = Array.from(
      element.querySelectorAll("input,button"),
      (control) => {
        const { x, y, width, height } = control.getBoundingClientRect();
        return { x, y, width, height };
      },
    );
    const centres = boxes.map((box) => box.y + box.height / 2);
    const colors = boxes.slice(1, -2).toSorted((a, b) => a.x - b.x);
    const gaps = colors.slice(1).map((next, index) => {
      const previous = colors.at(index);
      if (!previous) {
        return Number.NaN;
      }
      return next.x - previous.x - previous.width;
    });
    return {
      boxes,
      remaining: available - needed,
      spread: Math.max(...centres) - Math.min(...centres),
      gap: Math.min(...gaps),
      variation: Math.max(...gaps) - Math.min(...gaps),
      fits: boxes.every(
        ({ x, y, width, height }) =>
          x >= 0 &&
          y >= 0 &&
          x + width <= innerWidth &&
          y + height <= innerHeight,
      ),
    };
  });
  if (!result) {
    return panic("The group name needs a measurable field");
  }
  expect(result.boxes).toHaveLength(12);
  expect(result.fits).toBe(true);
  expect(result.remaining, JSON.stringify(result.boxes)).toBeGreaterThanOrEqual(
    0,
  );
  expect(result.spread).toBeLessThanOrEqual(1);
  expect(result.gap).toBeGreaterThanOrEqual(4);
  expect(result.variation).toBeLessThanOrEqual(1);
  return result.boxes;
};
