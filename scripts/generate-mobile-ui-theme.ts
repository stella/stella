// The mobile app's colours, from the same tokens the web uses.
//
// React Native cannot read `packages/ui/src/styles/theme.css`: its colours
// are `var()` chains into Tailwind's oklch palette, `color-mix()` and
// Tailwind's `--alpha()`. This resolves every semantic colour the web theme
// exposes (`@theme inline { --color-card: var(--card) }`) for light and dark
// into plain sRGB, so the app shows exactly the web's colours and a change to
// the web theme fails the generated-files check until the app takes it too.

import { panic } from "better-result";
import { transform } from "lightningcss";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import {
  AUTH_SKY_DEFAULT_PHASE,
  AUTH_SKY_PHASES,
} from "../packages/ui/src/lib/auth-sky.logic";
import type {
  AuthSkyPhase,
  AuthSkyScheme,
} from "../packages/ui/src/lib/auth-sky.logic";
import { writeOrCheckArtifacts } from "./generated-artifacts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const UI_THEME = path.join(REPO_ROOT, "packages/ui/src/styles/theme.css");
const UI_TEXT_SCALE_THEME = path.join(
  REPO_ROOT,
  "packages/ui/src/styles/text-scale-theme.css",
);
const OUTPUT = path.join(REPO_ROOT, "apps/mobile/src/ui-theme.gen.ts");
const CSS_OUTPUT = path.join(REPO_ROOT, "apps/mobile/ui-theme.gen.css");

type Scope = ReadonlyMap<string, string>;

/** Custom properties declared in the blocks whose selector is exactly `selector`. */
export const declarationsOf = (css: string, selector: string): Scope => {
  const found = new Map<string, string>();
  for (const block of css.split(/\n(?=[^\s{}][^{}]*\{)/u)) {
    if (block.slice(0, block.indexOf("{")).trim() !== selector) {
      continue;
    }
    for (const [, name, value] of block.matchAll(
      /(?<![\w-])(--[\w-]+)\s*:\s*([^\s;][^;]*);/gu,
    )) {
      if (name !== undefined && value !== undefined) {
        found.set(name, value.replaceAll(/\s+/gu, " ").trim());
      }
    }
  }
  return found;
};

/** The semantic colours the web theme exposes, as `--color-x` to `--x`. */
export const semanticColorsOf = (css: string): Map<string, string> => {
  const start = css.indexOf("@theme inline {");
  const block = css.slice(start, css.indexOf("\n}", start));
  const colors = new Map<string, string>();
  for (const [, name, source] of block.matchAll(
    /--color-([\w-]+)\s*:\s*var\((--[\w-]+)\)\s*;/gu,
  )) {
    if (name !== undefined && source !== undefined) {
      colors.set(name, source);
    }
  }
  return colors;
};

/**
 * Theme colours consumed outside web utilities: the option palette, carried
 * to native under its existing web names. (The sign-in sky has its own
 * table, `AUTH_SKY_COLORS`.)
 */
export const additionalColorsOf = (scope: Scope): Map<string, string> =>
  new Map(
    [...scope.keys()]
      .filter((name) => name.startsWith("--option-"))
      .map((name) => [name.slice(2), name]),
  );

/**
 * `value` with every `var()` replaced by its definition and Tailwind's
 * `--alpha(color / n%)` spelled as the `color-mix()` Tailwind emits for it.
 */
export const substitute = (
  value: string,
  scopes: readonly Scope[],
  depth = 0,
): string => {
  if (depth > 32) {
    return panic(`Theme variables reference each other: ${value}`);
  }
  const expanded = value.replaceAll(
    /var\((--[\w-]+)\)/gu,
    (_var, name: string) => {
      const definition = scopes
        .map((scope) => scope.get(name))
        .find((candidate) => candidate !== undefined);
      if (definition === undefined) {
        return panic(`The theme uses ${name}, which nothing defines`);
      }
      return substitute(definition, scopes, depth + 1);
    },
  );
  // Tailwind's `--alpha(color / n%)`, read once its colour is spelled out.
  return expanded.replaceAll(
    /(?<![\w-])--alpha\(((?:[^/()]|\([^()]*\))*)\/\s*([\d.]+%)\s*\)/gu,
    (_alpha, color: string, amount: string) =>
      `color-mix(in oklab, ${color.trim()} ${amount}, transparent)`,
  );
};

/** A static CSS colour as sRGB hex, the form React Native reads. */
export const toSrgb = (color: string): string => {
  const { code } = transform({
    filename: "theme.css",
    code: Buffer.from(`a{color:${color}}`),
    minify: true,
    // Safari 10 (lightningcss encodes a version as major << 16): old enough
    // that oklch, lab and color-mix() all lower to sRGB.
    targets: { safari: 655_360 },
  });
  const lowered = /^a\{color:(#[\da-f]+)[;}]/u.exec(code.toString())?.[1];
  if (lowered === undefined) {
    return panic(`Could not lower ${color} to sRGB: ${code.toString()}`);
  }
  return lowered;
};

const camelCase = (name: string) =>
  name.replaceAll(/-(\w)/gu, (_dash, letter: string) => letter.toUpperCase());

/** Tailwind's palette, which it declares once, inside `@layer theme`. */
export const paletteOf = (tailwindCss: string): Scope =>
  new Map(
    [
      ...tailwindCss.matchAll(
        /(?<![\w-])(--color-[\w-]+)\s*:\s*([^\s;][^;]*);/gu,
      ),
    ].flatMap(([, name, value]) =>
      name === undefined || value === undefined ? [] : [[name, value.trim()]],
    ),
  );

export const mobileUiTheme = (uiCss: string, tailwindCss: string) => {
  const palette = paletteOf(tailwindCss);
  const light = declarationsOf(uiCss, ":root");
  const dark = new Map([...light, ...declarationsOf(uiCss, ".dark")]);
  const colorsFor = (scope: Scope) =>
    Object.fromEntries(
      [...semanticColorsOf(uiCss), ...additionalColorsOf(light)].map(
        ([name, source]) => [
          name,
          toSrgb(substitute(`var(${source})`, [scope, palette])),
        ],
      ),
    );
  return { light: colorsFor(light), dark: colorsFor(dark) };
};

const SKY_ROOTS = {
  light: ":root",
  dark: ".dark",
} as const satisfies Record<AuthSkyScheme, string>;

/**
 * The rules a root showing `phase` in `scheme` takes the sign-in tint from,
 * the winning one first. A dark root matches the light sky rule too, which
 * outweighs the bare `.dark`; the dark sky rule comes later and wins.
 */
export const authSkySelectors = (
  phase: AuthSkyPhase,
  scheme: AuthSkyScheme,
): string[] => {
  const sky = (root: string) =>
    phase === AUTH_SKY_DEFAULT_PHASE ? [] : [`${root}[data-sky="${phase}"]`];
  return scheme === "light"
    ? [...sky(SKY_ROOTS.light), SKY_ROOTS.light]
    : [
        ...sky(SKY_ROOTS.dark),
        ...sky(SKY_ROOTS.light),
        SKY_ROOTS.dark,
        SKY_ROOTS.light,
      ];
};

const AUTH_TINT = "--auth-gradient-end";

/** The sign-in tint (`--auth-gradient-end`) of one sky phase, per scheme. */
export type AuthSkyColors = {
  phase: AuthSkyPhase;
  light: string;
  dark: string;
};

/**
 * The sign-in tint per sky phase, in the owner's phase order. Every phase but
 * the default must have its own rule in both schemes.
 */
export const authSkyColorsOf = (
  uiCss: string,
  tailwindCss: string,
): AuthSkyColors[] => {
  const palette = paletteOf(tailwindCss);
  const tint = (phase: AuthSkyPhase, scheme: AuthSkyScheme) => {
    const selectors = authSkySelectors(phase, scheme);
    const [own = ""] = selectors;
    if (!declarationsOf(uiCss, own).has(AUTH_TINT)) {
      return panic(`theme.css gives ${own} no ${AUTH_TINT}`);
    }
    const scopes = selectors.map((selector) => declarationsOf(uiCss, selector));
    return toSrgb(substitute(`var(${AUTH_TINT})`, [...scopes, palette]));
  };
  return AUTH_SKY_PHASES.map((phase) => ({
    phase,
    light: tint(phase, "light"),
    dark: tint(phase, "dark"),
  }));
};

/** Laid out as the repository's formatter would, so formatting never drifts it. */
export const renderMobileUiTheme = (
  theme: ReturnType<typeof mobileUiTheme>,
  sky: readonly AuthSkyColors[],
): string => {
  const scheme = (name: string, colors: Record<string, string>) => [
    `  ${name}: {`,
    ...Object.keys(colors)
      .toSorted()
      .map((key) => `    ${camelCase(key)}: ${JSON.stringify(colors[key])},`),
    "  },",
  ];
  return [
    "// Generated by scripts/generate-mobile-ui-theme.ts from",
    "// packages/ui/src/styles/theme.css. Do not edit; run it with --write.",
    "",
    "export const UI_COLORS = {",
    ...scheme("light", theme.light),
    ...scheme("dark", theme.dark),
    "} as const;",
    "",
    "export type UiColors = (typeof UI_COLORS)[keyof typeof UI_COLORS];",
    "",
    "/** The sign-in tint per sky phase (packages/ui/src/lib/auth-sky.logic.ts). */",
    "export const AUTH_SKY_COLORS = {",
    ...sky.flatMap(({ phase, light, dark }) => [
      `  ${phase}: {`,
      `    light: ${JSON.stringify(light)},`,
      `    dark: ${JSON.stringify(dark)},`,
      "  },",
    ]),
    "} as const;",
    "",
  ].join("\n");
};

/** The type sizes the web adds to Tailwind's scale (`text-2xs`, ...). */
export const extraTextSizesOf = (css: string): string[] => {
  const match = /@theme(?:\s+(?:inline|static))?\s*\{([\s\S]*?)\n\}/u.exec(css);
  if (match?.[1] === undefined) {
    return panic("text-scale-theme.css has no @theme block");
  }
  const sizes = [...match[1].matchAll(/(--text-[\w-]+)\s*:([^;]+);/gu)].flatMap(
    ([, name, value]) =>
      name === undefined || value === undefined
        ? []
        : [`${name}: ${value.trim()};`],
  );
  if (sizes.length === 0) {
    return panic("text-scale-theme.css @theme block defines no --text-* sizes");
  }
  return sizes;
};

/**
 * The same tokens for uniwind, the app's Tailwind: each web colour under its
 * web name (`bg-card`, `text-muted-foreground`), switched by colour scheme,
 * and the web's extra type sizes.
 */
export const renderMobileUiThemeCss = (
  theme: ReturnType<typeof mobileUiTheme>,
  textSizes: readonly string[],
): string => {
  const scheme = (name: string, colors: Record<string, string>) => [
    `    @variant ${name} {`,
    ...Object.keys(colors)
      .toSorted()
      .map((key) => `      --color-${key}: ${colors[key] ?? ""};`),
    "    }",
  ];
  return [
    "/* Generated by scripts/generate-mobile-ui-theme.ts from",
    "   packages/ui/src/styles/theme.css. Do not edit; run it with --write. */",
    "@theme {",
    ...textSizes.map((size) => `  ${size}`),
    "}",
    "",
    "@layer theme {",
    "  :root {",
    ...scheme("light", theme.light),
    ...scheme("dark", theme.dark),
    "  }",
    "}",
    "",
  ].join("\n");
};

export const generateMobileUiTheme = async (write: boolean) => {
  const tailwindTheme = createRequire(UI_THEME).resolve(
    "tailwindcss/theme.css",
  );
  const uiCss = await readFile(UI_THEME, "utf-8");
  const textScaleCss = await readFile(UI_TEXT_SCALE_THEME, "utf-8");
  const tailwindCss = await readFile(tailwindTheme, "utf-8");
  const theme = mobileUiTheme(uiCss, tailwindCss);
  return await writeOrCheckArtifacts(
    [
      {
        path: OUTPUT,
        contents: renderMobileUiTheme(
          theme,
          authSkyColorsOf(uiCss, tailwindCss),
        ),
      },
      {
        path: CSS_OUTPUT,
        contents: renderMobileUiThemeCss(theme, extraTextSizesOf(textScaleCss)),
      },
    ],
    { matched: "the web theme's colours", write },
  );
};

if (import.meta.main) {
  process.exitCode = await generateMobileUiTheme(
    process.argv.includes("--write"),
  );
}
