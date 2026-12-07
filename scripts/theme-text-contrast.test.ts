import { expect, test } from "bun:test";

import {
  compositeOver,
  contrastRatio,
  THEME_SCHEMES,
  themeColorOf,
} from "./theme-contrast";

// Text needs 4.5:1 against what it sits on (WCAG 1.4.3, AA). These are the
// foreground tokens product text is coloured with; each translucent one is
// composited onto the surface first, as the browser paints it.
const TEXT_TOKENS = [
  "--foreground",
  "--muted-foreground",
  "--foreground-muted",
] as const;

const SURFACES = ["--background", "--card", "--popover"] as const;

const ratioOn = (
  selectors: readonly string[],
  token: string,
  surface: string,
) => {
  const ground = themeColorOf(selectors, surface);
  return contrastRatio(
    compositeOver(themeColorOf(selectors, token), ground),
    ground,
  );
};

test("compositing blends a translucent colour over its surface", () => {
  expect(compositeOver("#17171780", "#fff")).toBe("#8b8b8b");
  expect(compositeOver("#000", "#ffffff")).toBe("#000000");
});

for (const [scheme, selectors] of Object.entries(THEME_SCHEMES)) {
  test(`text tokens stand 4.5:1 on the page, cards and popovers (${scheme})`, () => {
    for (const token of TEXT_TOKENS) {
      for (const surface of SURFACES) {
        expect({
          token,
          surface,
          passes: ratioOn(selectors, token, surface) >= 4.5,
        }).toEqual({ token, surface, passes: true });
      }
    }
  });
}

// `foreground-subtle` and `foreground-disabled` are attenuations for fills
// (and, for the latter, disabled controls). They fall under 4.5:1, which is
// why `no-raw-foreground-opacity` rejects them on text. If one is ever raised
// to pass, move it into TEXT_TOKENS and lift its ban there.
test("the subtle and disabled attenuations fall under the text floor, so text may not use them", () => {
  for (const token of ["--foreground-subtle", "--foreground-disabled"]) {
    expect(ratioOn(THEME_SCHEMES.light, token, "--background")).toBeLessThan(
      4.5,
    );
  }
});
