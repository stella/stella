import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { browserSuite, coveredBy } from "./ci-browser-suites";
import {
  POPUP_APP_TOKENS,
  popupTheme,
  renderPopupTheme,
} from "./generate-extension-popup-theme";
import { GENERATORS } from "./generated-files";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const POPUP_SHEET = "apps/extension/src/entrypoints/popup/theme.gen.css";

// A change to the app theme that moves a popup colour regenerates the popup
// sheet in the same change (the generated-files check fails until it does),
// and that sheet is an input of the extension browser suite: so the change
// selects the extension specs on the pull request and in the merge group.
test("an app theme change reaches the extension specs through the popup sheet", () => {
  const generator = GENERATORS.find(({ id }) => id === "extension-popup-theme");
  expect(generator?.outputs).toEqual([POPUP_SHEET]);
  expect(generator?.inputs).toContain("packages/ui/src/styles/theme.css");
  const suite = browserSuite("extension");
  const inputs: readonly string[] = "inputs" in suite ? suite.inputs : [];
  expect(inputs.some((input) => coveredBy(POPUP_SHEET, input))).toBe(true);
});

const APP_CSS = `:root {
  --background: var(--color-white);
  --foreground: var(--color-neutral-900);
  --muted-foreground: color-mix(in srgb, var(--color-neutral-500) 90%, var(--color-black));
  --primary: var(--color-neutral-800);
  --primary-foreground: var(--color-neutral-50);
  --secondary-foreground: var(--color-neutral-900);
  --success-foreground: var(--color-emerald-700);
  --warning-foreground: var(--color-amber-700);
  --border: --alpha(var(--color-black) / 10%);
  --input: --alpha(var(--color-black) / 12%);
}
.dark {
  --background: var(--color-neutral-950);
  --foreground: var(--color-neutral-100);
}
`;

const PALETTE = `@layer theme {
  :root {
    --color-white: #fff;
    --color-black: #000;
    --color-neutral-50: oklch(98.5% 0 0);
    --color-neutral-100: oklch(97% 0 0);
    --color-neutral-500: oklch(55.6% 0 0);
    --color-neutral-800: oklch(26.9% 0 0);
    --color-neutral-900: oklch(20.5% 0 0);
    --color-neutral-950: oklch(14.5% 0 0);
    --color-emerald-700: oklch(50.8% 0.118 165.612);
    --color-amber-700: oklch(55.5% 0.163 48.998);
  }
}
`;

describe("extension popup theme", () => {
  test("resolves every popup token from the app's light and dark tokens", () => {
    const theme = popupTheme(APP_CSS, PALETTE);
    expect([...theme.light.keys()]).toEqual(
      POPUP_APP_TOKENS.map(([token]) => token),
    );
    expect(theme.light.get("--background")).toBe("#fff");
    // Spelled out in the app's own colour functions, for Chrome to paint.
    expect(theme.dark.get("--background")).toBe("oklch(14.5% 0 0)");
    expect(theme.light.get("--muted-foreground")).toBe(
      "color-mix(in srgb, oklch(55.6% 0 0) 90%, #000)",
    );
    expect(theme.light.get("--border")).toBe(
      "color-mix(in oklab, #000 10%, transparent)",
    );
    // A dark scheme inherits what `.dark` does not set.
    expect(theme.dark.get("--primary")).toBe(theme.light.get("--primary"));
    // The idle dot takes the muted text colour.
    expect(theme.light.get("--status-idle")).toBe(
      theme.light.get("--muted-foreground"),
    );
    expect(renderPopupTheme(theme)).toContain(
      "@media (prefers-color-scheme: dark) {",
    );
  });

  test("the popup stylesheet reads only tokens the generator writes", () => {
    const style = readFileSync(
      path.join(REPO_ROOT, "apps/extension/src/entrypoints/popup/style.css"),
      "utf-8",
    );
    const written = new Set<string>(POPUP_APP_TOKENS.map(([token]) => token));
    const used = new Set(
      [...style.matchAll(/var\((--[\w-]+)\)/gu)].map(([, name]) => name),
    );
    expect(
      [...used].filter((name) => name === undefined || !written.has(name)),
    ).toEqual([]);
  });
});
