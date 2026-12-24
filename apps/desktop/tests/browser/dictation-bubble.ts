import type { Page } from "@playwright/test";

/** What is wrong with how the dictation bubble on the page holds its status
 *  words and its waves: nothing, when the words stand on one line and the
 *  waves beside them, both within its padding. */
export const bubbleFaults = async (page: Page) =>
  await page.locator("section:has(canvas)").evaluate((bubble) => {
    const status = bubble.querySelector("p");
    const waves = bubble.querySelector("canvas")?.getBoundingClientRect();
    if (status === null || waves === undefined) {
      return ["the words or the waves are missing"];
    }
    const text = document.createRange();
    text.selectNodeContents(status);
    // The boxes are those of the words and of the elements around them, which
    // are a little taller; the lowest is one line of words.
    const line = Math.min(
      ...Array.from(text.getClientRects(), ({ height }) => height),
    );
    const words = text.getBoundingClientRect();
    const box = bubble.getBoundingClientRect();
    const style = getComputedStyle(bubble);
    const left =
      box.left +
      Number.parseFloat(style.borderLeftWidth) +
      Number.parseFloat(style.paddingLeft);
    const right =
      box.right -
      Number.parseFloat(style.borderRightWidth) -
      Number.parseFloat(style.paddingRight);
    // Less than a pixel is rounding.
    const faults = {
      "the waves leave the bubble":
        waves.left < left - 1 || waves.right > right + 1,
      "the words leave the bubble":
        words.left < left - 1 || words.right > right + 1,
      "the words run into the waves":
        Math.min(words.right, waves.right) - Math.max(words.left, waves.left) >
        1,
      "the words take more than one line": words.height > line * 1.5,
    };
    return Object.entries(faults).flatMap(([fault, found]) =>
      found ? [fault] : [],
    );
  });
