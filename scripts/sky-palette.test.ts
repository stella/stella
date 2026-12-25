// stella has one palette. What only tells things apart takes a step of a sky
// colour; red, green and amber are the status tokens and nothing else.

import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { CLIPBOARD_GROUP_COLOR_PRESETS } from "../apps/desktop/src/clipboard/clipboard-style";
import { contrastRatio } from "../apps/web/e2e/helpers/contrast-ratio";
import {
  paletteColorOf,
  statusColors,
} from "../packages/ui/src/lib/option-color";
import { declarationsOf } from "./generate-mobile-ui-theme";
import { THEME_SCHEMES, themeColorOf, uiThemeCss } from "./theme-contrast";

const ROOT = path.resolve(import.meta.dirname, "..");
const root = declarationsOf(uiThemeCss, ":root");
const SKY_STEP = /^var\(--sky-[a-z]+-(?:tint|soft|main|text)\)$/u;
const NEUTRAL_OPTION = /^--option-(?:gray|empty)/u;
const STATUS_TOKEN = { red: "destructive", amber: "warning", green: "success" };

const STATUS_OPTION = new RegExp(
  `^--option-(?:${statusColors.join("|")})(?:-|$)`,
  "u",
);

const skyNames = [...root.keys()].flatMap((name) => {
  const sky = /^--sky-([a-z]+)-main$/u.exec(name)?.[1];
  return sky === undefined ? [] : [sky];
});

describe("the sky palette", () => {
  test("every chart and option colour is a step of it", () => {
    const strays = [...root].filter(
      ([name, value]) =>
        /^--(?:chart|option)-/u.test(name) &&
        !NEUTRAL_OPTION.test(name) &&
        !STATUS_OPTION.test(name) &&
        !SKY_STEP.test(value),
    );
    expect(skyNames.length).toBe(8);
    expect(strays).toEqual([]);
  });

  test("a former name paints exactly the colour it is mapped to", () => {
    const names = [...root.keys()].flatMap((name) => {
      const option = /^--option-([a-z]+)$/u.exec(name)?.[1];
      return option === undefined ||
        option === "empty" ||
        statusColors.some((status) => status === option)
        ? []
        : [option];
    });
    expect(names.length).toBeGreaterThan(8);
    for (const name of names) {
      const painted = paletteColorOf(name);
      for (const step of ["", "-bg", "-fg", "-soft"]) {
        expect(root.get(`--option-${name}${step}`), name + step).toBe(
          root.get(`--option-${String(painted)}${step}`),
        );
      }
    }
  });

  test("red, amber and green are the status colours, and read as a tag", () => {
    for (const name of statusColors) {
      expect(root.get(`--option-${name}`)).toBe(`var(--${STATUS_TOKEN[name]})`);
      for (const selectors of Object.values(THEME_SCHEMES)) {
        expect(
          contrastRatio(
            themeColorOf(selectors, `--option-${name}-fg`),
            themeColorOf(selectors, `--option-${name}-bg`),
          ),
          `${name} in ${selectors.join(" ")}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("the clipboard's group colours are gray and the palette's", () => {
    const [, ...groups] = CLIPBOARD_GROUP_COLOR_PRESETS;
    expect(groups.map(String)).toEqual(
      skyNames.map((name) => themeColorOf([":root"], `--sky-${name}-main`)),
    );
  });

  test("the text step reads on the page and on its tint", () => {
    for (const selectors of Object.values(THEME_SCHEMES)) {
      for (const name of skyNames) {
        const text = themeColorOf(selectors, `--sky-${name}-text`);
        for (const ground of ["--background", `--sky-${name}-tint`]) {
          expect(
            contrastRatio(text, themeColorOf(selectors, ground)),
            `${name} on ${ground} in ${selectors.join(" ")}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  test("the landing's option colours are the palette's", async () => {
    const css = await readFile(
      path.join(ROOT, "apps/landing/src/styles/global.css"),
      { encoding: "utf-8" },
    );
    const previewColors = [
      ...(
        await readFile(
          path.join(
            ROOT,
            "packages/workspace-ui/src/feature-previews/mock-data.ts",
          ),
          { encoding: "utf-8" },
        )
      ).matchAll(/"(--option-[a-z]+)"/gu),
    ].flatMap(([, name]) => (name === undefined ? [] : [name]));
    expect(previewColors.length).toBeGreaterThan(0);
    // A matter's tile picks its letter with light-dark().
    expect(css).toMatch(/:root \{[^}]*color-scheme: light;/u);
    expect(css).toMatch(/\.dark \{[^}]*color-scheme: dark;/u);
    for (const [selector, selectors] of [
      [":root", THEME_SCHEMES.light],
      [".dark", THEME_SCHEMES.dark],
    ] as const) {
      const landing = declarationsOf(css, selector);
      for (const name of previewColors) {
        for (const token of [name, `${name}-soft`]) {
          expect(landing.get(token), `${token} in ${selector}`).toBe(
            themeColorOf(selectors, token),
          );
        }
      }
    }
  });

  test("no stylesheet takes a Tailwind hue except for a status", async () => {
    const STATUS = /^\s*--(?:destructive|warning|highlight)(?:-foreground)?:/u;
    const HUE =
      /--color-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d/u;
    const strays: string[] = [];
    let scanned = 0;
    for await (const file of new Glob("{apps,packages}/*/src/**/*.css").scan(
      ROOT,
    )) {
      if (file.includes("/generated/")) {
        continue;
      }
      scanned += 1;
      const css = await readFile(path.join(ROOT, file), "utf-8");
      let declaration = "";
      for (const line of css.split("\n")) {
        if (/^\s*--[\w-]+:/u.test(line)) {
          declaration = line;
        }
        if (HUE.test(line) && !STATUS.test(declaration)) {
          strays.push(`${file}: ${line.trim()}`);
        }
      }
    }
    expect(scanned).toBeGreaterThan(10);
    expect(strays).toEqual([]);
  });
});
