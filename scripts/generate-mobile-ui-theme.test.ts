import { expect, test } from "bun:test";

import {
  additionalColorsOf,
  authSkyColorsOf,
  declarationsOf,
  extraTextSizesOf,
  mobileUiTheme,
  semanticColorsOf,
  substitute,
  toSrgb,
} from "./generate-mobile-ui-theme";

const PALETTE = `@layer theme {
  :root, :host {
    --color-black: #000;
    --color-white: #fff;
    --color-neutral-800: oklch(26.9% 0 0);
  }
}`;

const UI = `@theme inline {
  --color-background: var(--background);
  --color-border: var(--border);
}

:root {
  --background: var(--color-white);
  --border: --alpha(var(--color-black) / 10%);
}

.dark {
  --background: var(--color-neutral-800);
}
`;

test("reads the custom properties of an exact selector", () => {
  expect([...declarationsOf(UI, ".dark")]).toEqual([
    ["--background", "var(--color-neutral-800)"],
  ]);
});

test("reads the semantic colours the web theme exposes", () => {
  expect([...semanticColorsOf(UI)]).toEqual([
    ["background", "--background"],
    ["border", "--border"],
  ]);
});

test("spells Tailwind's --alpha() as the color-mix() it compiles to", () => {
  expect(
    substitute("--alpha(var(--x) / 4%)", [new Map([["--x", "#000"]])]),
  ).toBe("color-mix(in oklab, #000 4%, transparent)");
});

test("refuses a variable nothing defines", () => {
  expect(() => substitute("var(--missing)", [new Map()])).toThrow("--missing");
});

test("refuses a text-scale stylesheet without a @theme block or --text-* sizes", () => {
  expect(() => extraTextSizesOf(":root { --text-2xs: 0.6875rem; }\n")).toThrow(
    "no @theme block",
  );
  expect(() =>
    extraTextSizesOf("@theme static {\n  --foo: 1rem;\n}\n"),
  ).toThrow("no --text-* sizes");
});

test("lowers oklch and color-mix() to sRGB hex", () => {
  expect(toSrgb("oklch(26.9% 0 0)")).toBe("#262626");
  expect(toSrgb("color-mix(in oklab, #000 10%, transparent)")).toBe(
    "#0000001a",
  );
});

test("dark mode overrides light, and both fall back to the palette", () => {
  expect(mobileUiTheme(UI, PALETTE)).toEqual({
    light: { background: "#fff", border: "#0000001a" },
    dark: { background: "#262626", border: "#0000001a" },
  });
});

test("carries the option palette under its web names", () => {
  const scope = declarationsOf(
    `:root {
  --background: #fff;
  --option-red: #f00;
  --option-red-bg: color-mix(in srgb, var(--option-red) 12%, #fff);
}`,
    ":root",
  );
  expect(additionalColorsOf(scope)).toEqual(
    new Map([
      ["option-red", "--option-red"],
      ["option-red-bg", "--option-red-bg"],
    ]),
  );
});

test("carries the sign-in sky per phase without adding web utility colours", () => {
  // theme.css declares the sky in its own trailing :root and .dark blocks,
  // after the main ones and before a utility with a dark variant.
  const sky = (phase: string, light: string, dark: string) => `
:root[data-sky="${phase}"] {
  --auth-gradient-end: ${light};
}

.dark[data-sky="${phase}"] {
  --auth-gradient-end: ${dark};
}
`;
  const css = `${UI}
/* Screen accents, the same in every palette. */
:root {
  --auth-gradient-end: #cbe1fc;
}

.dark {
  --auth-gradient-end: #1a3a5c;
}
${sky("dawn", "#fad8cb", "#3b2638")}${sky("golden", "#f7dcb4", "#3d2a1c")}${sky("dusk", "#e5daf8", "#2a2148")}
@utility example-tile {
  background-color: oklch(0.94 0.045 var(--example-hue));

  @variant dark {
    background-color: oklch(0.32 0.05 var(--example-hue));
  }
}
`;
  expect(authSkyColorsOf(css, PALETTE)).toEqual([
    { phase: "dawn", light: "#fad8cb", dark: "#3b2638" },
    { phase: "day", light: "#cbe1fc", dark: "#1a3a5c" },
    { phase: "golden", light: "#f7dcb4", dark: "#3d2a1c" },
    { phase: "dusk", light: "#e5daf8", dark: "#2a2148" },
  ]);
  expect(mobileUiTheme(css, PALETTE)).toEqual({
    light: { background: "#fff", border: "#0000001a" },
    dark: { background: "#262626", border: "#0000001a" },
  });
  expect(semanticColorsOf(css).has("auth-gradient-end")).toBe(false);
});

test("refuses a sky phase the theme gives no tint", () => {
  const css = `${UI}
:root {
  --auth-gradient-end: #cbe1fc;
}

.dark {
  --auth-gradient-end: #1a3a5c;
}
`;
  expect(() => authSkyColorsOf(css, PALETTE)).toThrow(
    ':root[data-sky="dawn"] no --auth-gradient-end',
  );
});
