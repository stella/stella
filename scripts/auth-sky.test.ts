import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { runInNewContext } from "node:vm";

import { contrastRatio } from "../apps/web/e2e/helpers/contrast-ratio";
import {
  AUTH_SKY_DEFAULT_PHASE,
  AUTH_SKY_PHASES,
  authSkyPhaseAt,
} from "../packages/ui/src/lib/auth-sky.logic";
import type {
  AuthSkyPhase,
  AuthSkyScheme,
} from "../packages/ui/src/lib/auth-sky.logic";
import { authSkySelectors } from "./generate-mobile-ui-theme";
import {
  isDarkScheme,
  THEME_SCHEMES,
  themeColorOf,
  uiThemeCss,
} from "./theme-contrast";

// The sign-in sky's phases have one owner, packages/ui/src/lib/auth-sky.logic.ts,
// and their colours are theme.css tokens. The web picks the phase in a plain
// pre-paint script and colours it in theme.css, neither of which can import
// the owner, so both are held to it here: the script is run through every
// hour, and theme.css's rules are read.

const PREPAINT = path.resolve(
  import.meta.dirname,
  "../apps/web/public/prepaint-init.js",
);
const prepaintSource = await readFile(PREPAINT, "utf-8");

/** The `data-sky` the pre-paint script sets on a root whose local hour is `hour`. */
const prepaintSkyAt = (hour: number, theme: string): string | undefined => {
  const dataset: Record<string, string> = { theme };
  const root = {
    classList: { toggle: () => true },
    dataset,
    style: {},
  };
  class LocalDate {
    getHours() {
      return hour;
    }
  }
  runInNewContext(prepaintSource, {
    Date: LocalDate,
    document: { documentElement: root },
    matchMedia: () => ({ matches: true }),
  });
  return dataset["sky"];
};

describe("the web's pre-paint script", () => {
  test("picks the owner's phase for every local hour", () => {
    for (let hour = 0; hour < 24; hour++) {
      expect({ hour, sky: prepaintSkyAt(hour, "light") }).toEqual({
        hour,
        sky: authSkyPhaseAt(hour),
      });
    }
  });

  test("picks the phase whatever the colour scheme", () => {
    for (const theme of ["dark", "system"]) {
      expect(prepaintSkyAt(18, theme)).toBe(authSkyPhaseAt(18));
    }
  });
});

const SCHEME_ROOTS = {
  light: ":root",
  dark: ".dark",
} as const satisfies Record<AuthSkyScheme, string>;

/** Every selector that declares the sign-in tint. */
const tintSelectors = (css: string): string[] =>
  [
    ...css
      .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
      .matchAll(/^([^\s{}][^{}]*?)\s*\{[^{}]*?--auth-gradient-end\s*:/gmu),
  ].flatMap(([, selector]) => (selector === undefined ? [] : [selector]));

/** The sign-in tint a root showing `phase` in `scheme` resolves to. */
const skyTint = (phase: AuthSkyPhase, scheme: AuthSkyScheme) =>
  themeColorOf(authSkySelectors(phase, scheme), "--auth-gradient-end");

describe("theme.css", () => {
  test("declares the sign-in tint for exactly the owner's phases and schemes", () => {
    const expected = Object.values(SCHEME_ROOTS).flatMap((root) =>
      AUTH_SKY_PHASES.map((phase) =>
        phase === AUTH_SKY_DEFAULT_PHASE
          ? root
          : `${root}[data-sky="${phase}"]`,
      ),
    );
    expect(tintSelectors(uiThemeCss).toSorted()).toEqual(expected.toSorted());
  });

  test("gives every phase its own tint in each scheme", () => {
    for (const scheme of ["light", "dark"] as const) {
      const tints = AUTH_SKY_PHASES.map((phase) => skyTint(phase, scheme));
      expect(new Set(tints).size).toBe(AUTH_SKY_PHASES.length);
    }
  });

  test("keeps the bare scheme tint for the default phase", () => {
    expect(authSkySelectors(AUTH_SKY_DEFAULT_PHASE, "light")).toEqual([
      SCHEME_ROOTS.light,
    ]);
    expect(authSkySelectors(AUTH_SKY_DEFAULT_PHASE, "dark")).toEqual([
      SCHEME_ROOTS.dark,
      SCHEME_ROOTS.light,
    ]);
  });

  test("puts each dark sky after its light one", () => {
    // `:root[data-sky]` and `.dark[data-sky]` weigh the same and both match a
    // dark root, so the dark rule must come later or a dark root shows a light
    // sky. (Either outweighs the bare `:root` and `.dark` tints.)
    for (const phase of AUTH_SKY_PHASES) {
      if (phase === AUTH_SKY_DEFAULT_PHASE) {
        continue;
      }
      const light = uiThemeCss.indexOf(`:root[data-sky="${phase}"] {`);
      const dark = uiThemeCss.indexOf(`.dark[data-sky="${phase}"] {`);
      expect({ phase, light: light !== -1, darkAfter: dark > light }).toEqual({
        phase,
        light: true,
        darkAfter: true,
      });
    }
  });
});

/** WCAG AA for body text. */
const AA_TEXT = 4.5;

describe("text over the sign-in sky", () => {
  for (const [scheme, selectors] of Object.entries(THEME_SCHEMES)) {
    const shade: AuthSkyScheme = isDarkScheme(selectors) ? "dark" : "light";
    const daySky = skyTint(AUTH_SKY_DEFAULT_PHASE, shade);
    for (const token of ["--foreground", "--muted-foreground"]) {
      test(`${token} keeps its daytime contrast or AA in every phase (${scheme})`, () => {
        const text = themeColorOf(selectors, token);
        const daytime = contrastRatio(text, daySky);
        for (const phase of AUTH_SKY_PHASES) {
          const ratio = contrastRatio(text, skyTint(phase, shade));
          expect({
            phase,
            readable: ratio >= daytime || ratio >= AA_TEXT,
          }).toEqual({ phase, readable: true });
        }
      });
    }
  }
});
