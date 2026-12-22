import { expect, test } from "bun:test";

import { contrastRatio } from "../apps/web/e2e/helpers/contrast-ratio";
import { THEME_SCHEMES, themeColorOf } from "./theme-contrast";

// A switch says "on" by its track's colour as much as by its thumb's side,
// so each track must stand out from the surfaces a switch sits on: WCAG's
// non-text contrast (1.4.11) asks for 3:1, in every palette and scheme.

for (const [scheme, selectors] of Object.entries(THEME_SCHEMES)) {
  test(`both switch tracks stand 3:1 against the page and cards (${scheme})`, () => {
    for (const track of ["--switch-track", "--switch-track-checked"]) {
      for (const surface of ["--background", "--card", "--popover"]) {
        expect({
          track,
          surface,
          ratio:
            contrastRatio(
              themeColorOf(selectors, track),
              themeColorOf(selectors, surface),
            ) >= 3,
        }).toEqual({ track, surface, ratio: true });
      }
    }
  });

  test(`the on and off tracks differ under the white thumb (${scheme})`, () => {
    const thumb = themeColorOf(selectors, "--switch-thumb");
    expect(thumb).toBe("#fff");
    expect(themeColorOf(selectors, "--switch-track-checked")).not.toBe(
      themeColorOf(selectors, "--switch-track"),
    );
  });
}
