import type { Page } from "@playwright/test";

/** The visible letters and digits set in the product's typeface that no face
 *  the app loaded itself draws at their weight. A face installed on the
 *  computer is not in `document.fonts`, so a window that only looks right
 *  because of one fails; so does a weight the browser would make up. Text on
 *  another stack (code, the clipboard's system typeface) is left out.
 *
 *  Runs in the page, so it uses nothing from this module. */
const undrawnLetters = (): string[] => {
  const unquoted = (family: string) =>
    family.trim().replaceAll(/^["']|["']$/gu, "");
  const loaded = [...document.fonts]
    .filter(({ status }) => status === "loaded")
    .map(({ family, unicodeRange, weight }) => {
      const [lightest = weight, heaviest = lightest] = weight.split(" ");
      return {
        family: unquoted(family),
        heaviest: Number(heaviest),
        lightest: Number(lightest),
        ranges: unicodeRange.split(",").map((range) => {
          const [from = "", to = from] = range.trim().slice(2).split("-");
          return {
            from: Number.parseInt(from, 16),
            to: Number.parseInt(to, 16),
          };
        }),
      };
    });
  const undrawn = new Set<string>();
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const { parentElement: owner, textContent } = texts.currentNode;
    if (
      !owner?.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
    ) {
      continue;
    }
    const { fontFamily, fontWeight } = getComputedStyle(owner);
    const weight = Number(fontWeight);
    const stack = fontFamily.split(",").map(unquoted);
    // The product's stack names its faces before the generic families.
    const own = stack.slice(0, Math.max(stack.indexOf("ui-sans-serif"), 0));
    if (own.length === 0) {
      continue;
    }
    for (const letter of textContent?.match(/[\p{L}\p{N}]/gu) ?? []) {
      const code = letter.codePointAt(0) ?? 0;
      const drawn = loaded.some(
        ({ family, heaviest, lightest, ranges }) =>
          own.includes(family) &&
          lightest <= weight &&
          weight <= heaviest &&
          ranges.some(({ from, to }) => from <= code && code <= to),
      );
      if (!drawn) {
        undrawn.add(`${letter} at ${weight}`);
      }
    }
  }
  return [...undrawn];
};

/** The letters on screen now that the app has no face of its own for. */
export const lettersWithoutAppFace = async (page: Page) => {
  await page.evaluate(async () => {
    // Faces load once layout asks for them.
    document.body.getBoundingClientRect();
    await document.fonts.ready;
  });
  return await page.evaluate(undrawnLetters);
};
