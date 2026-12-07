// Resolved theme colours and WCAG contrast, for the tests that hold theme
// tokens to a contrast floor in every palette and colour scheme.

import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import { declarationsOf, substitute, toSrgb } from "./generate-mobile-ui-theme";

const UI_THEME = path.resolve(
  import.meta.dirname,
  "../packages/ui/src/styles/theme.css",
);

/** packages/ui's theme stylesheet, as written. */
export const uiThemeCss = await readFile(UI_THEME, "utf-8");

const tailwindCss = await readFile(
  createRequire(UI_THEME).resolve("tailwindcss/theme.css"),
  "utf-8",
);
const tailwindPalette = new Map(
  [
    ...tailwindCss.matchAll(
      /(?<![\w-])(--color-[\w-]+)\s*:\s*([^\s;][^;]*);/gu,
    ),
  ].flatMap(([, name, value]) =>
    name === undefined || value === undefined ? [] : [[name, value.trim()]],
  ),
);

/** Each palette and scheme, its own declarations first. */
export const THEME_SCHEMES = {
  light: [":root"],
  dark: [".dark", ":root"],
  "flexoki light": [".palette-flexoki", ":root"],
  "flexoki dark": [
    ".palette-flexoki.dark",
    ".palette-flexoki",
    ".dark",
    ":root",
  ],
  "nord light": [".palette-nord", ":root"],
  "nord dark": [".palette-nord.dark", ".palette-nord", ".dark", ":root"],
} as const satisfies Record<string, readonly string[]>;

/** Whether a scheme's selectors put it in dark mode. */
export const isDarkScheme = (selectors: readonly string[]): boolean =>
  selectors.includes(".dark");

/** A theme token's colour in the scheme named by `selectors`, as sRGB hex. */
export const themeColorOf = (
  selectors: readonly string[],
  token: string,
): string => {
  const scopes = [
    ...selectors.map((selector) => declarationsOf(uiThemeCss, selector)),
    tailwindPalette,
  ];
  return toSrgb(substitute(`var(${token})`, scopes));
};

const channel = (hex: string, index: number) => {
  const value = Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance of an opaque `#rrggbb` (or `#rgb`) colour. */
const luminance = (color: string) => {
  const hex = color.replace(
    /^#(?<r>[\da-f])(?<g>[\da-f])(?<b>[\da-f])$/u,
    "#$<r>$<r>$<g>$<g>$<b>$<b>",
  );
  if (!/^#[\da-f]{6}$/u.test(hex)) {
    return panic(`Expected an opaque colour, got ${color}`);
  }
  return (
    0.2126 * channel(hex, 0) +
    0.7152 * channel(hex, 1) +
    0.0722 * channel(hex, 2)
  );
};

/** WCAG contrast ratio between two opaque colours, from 1 to 21. */
export const contrastRatio = (a: string, b: string): number => {
  const [lighter, darker] = [luminance(a), luminance(b)].toSorted(
    (x, y) => y - x,
  );
  return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05);
};

// `#rgb` and `#rgba` written out as `#rrggbb` and `#rrggbbaa`.
const expandHex = (color: string) =>
  /^#[\da-f]{3,4}$/u.test(color)
    ? `#${[...color.slice(1)].map((digit) => digit + digit).join("")}`
    : color;

/**
 * `color` as it paints over the opaque `surface`: a translucent token
 * (`#rrggbbaa`) blended in sRGB, as the browser composites it.
 */
export const compositeOver = (color: string, surface: string): string => {
  const top = expandHex(color);
  const bottom = expandHex(surface);
  if (!/^#[\da-f]{6}(?:[\da-f]{2})?$/u.test(top)) {
    return panic(`Expected a hex colour, got ${color}`);
  }
  if (!/^#[\da-f]{6}$/u.test(bottom)) {
    return panic(`Expected an opaque surface, got ${surface}`);
  }
  const byte = (hex: string, index: number) =>
    Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
  const alpha = top.length === 9 ? byte(top, 3) / 255 : 1;
  return `#${[0, 1, 2]
    .map((index) =>
      Math.round(byte(top, index) * alpha + byte(bottom, index) * (1 - alpha))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
};
