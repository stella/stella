import { getCompatibleVersions } from "baseline-browser-mapping";
import { panic } from "better-result";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  BROWSER_FLOOR,
  type BrowserFloor,
  FLOOR_RAISING_FEATURES,
  WEB_BROWSERS,
  type WebBrowser,
  type WebBrowserMinimum,
} from "../src/lib/browser-support/browser-floor";
import { PDF_REQUIRED_BROWSER_FEATURES } from "../src/lib/browser-support/required-browser-features";
import { compareVersions, compatRelease } from "./compat-release";

// Derives the browser floor src/lib/browser-support/browser-floor.ts pins
// (in browser-floor.gen.json): the later of Baseline "widely available" (a
// feature has shipped in every core browser for 30 months, from
// baseline-browser-mapping and today's date) and FLOOR_RAISING_FEATURES, the
// newer APIs the app uses throughout; the PDF viewer's floor raises it by
// PDF_REQUIRED_BROWSER_FEATURES. When the derivation moves, the check notes
// the drift; moving the floor is `bun scripts/browser-range.ts --write` in
// apps/web and a commit.
//
//   bun scripts/browser-range.ts --write   pin the floor today's data gives
//   bun scripts/browser-range.ts --check   print the drift, never fail

const isWebBrowser = (browser: string): browser is WebBrowser =>
  WEB_BROWSERS.some((known) => known === browser);

export const BROWSER_FLOOR_PATH = fileURLToPath(
  new URL("../src/lib/browser-support/browser-floor.gen.json", import.meta.url),
);

const VERSION = /^\d+(?:\.\d+)*$/u;

/** Today's Baseline widely available minimums, from baseline-browser-mapping. */
export const baselineMinimums = (): WebBrowserMinimum[] => {
  const versions = new Map<WebBrowser, string>();
  for (const { browser, version } of getCompatibleVersions()) {
    if (isWebBrowser(browser)) {
      versions.set(browser, version);
    }
  }
  return WEB_BROWSERS.map((browser) => {
    const version = versions.get(browser);
    if (version === undefined || !VERSION.test(version)) {
      return panic(
        `baseline-browser-mapping returned no widely available ${browser} version (got ${String(version)}); update baseline-browser-mapping or fix the browser keys in browser-floor.gen.json.`,
      );
    }
    return { browser, version };
  });
};

const versionsOf = (minimums: readonly WebBrowserMinimum[]) =>
  Object.fromEntries(
    minimums.map(({ browser, version }) => [browser, version]),
  );

const renderFloor = (floor: BrowserFloor) =>
  `${JSON.stringify(
    { app: versionsOf(floor.app), pdf: versionsOf(floor.pdf) },
    null,
    2,
  )}\n`;

/** Browsers whose pinned floor differs from `derived`, as notes. */
export const floorDrift = (
  floor: readonly WebBrowserMinimum[],
  derived: readonly WebBrowserMinimum[],
): string[] =>
  floor.flatMap(({ browser, version }) => {
    const current = derived.find((entry) => entry.browser === browser);
    return current === undefined || current.version === version
      ? []
      : [`${browser} ${version} (today's data gives ${current.version})`];
  });

/** The compat data path of a builtin API name (`Map.prototype.getOrInsert`). */
const builtinCompatPath = (api: string) => {
  const [owner = "", ...rest] = api.replace(".prototype.", ".").split(".");
  return `javascript.builtins.${owner}.${rest.length === 0 ? owner : rest.join(".")}`;
};

/** `minimums`, each raised to the latest first release among `compat` paths. */
const raise = (
  minimums: readonly WebBrowserMinimum[],
  compat: readonly string[],
): WebBrowserMinimum[] =>
  minimums.map(({ browser, version }) => {
    let floor = version;
    for (const path of compat) {
      const release = compatRelease(path, browser);
      if (typeof release !== "string") {
        return panic(
          `@mdn/browser-compat-data gives no ${browser} release for ${path}; fix FLOOR_RAISING_FEATURES or PDF_REQUIRED_BROWSER_FEATURES.`,
        );
      }
      if (compareVersions(release, floor) > 0) {
        floor = release;
      }
    }
    return { browser, version: floor };
  });

/** The PDF viewer's floor on top of the app's `app` floor. */
export const pdfFloorFor = (
  app: readonly WebBrowserMinimum[],
): WebBrowserMinimum[] =>
  raise(
    app,
    PDF_REQUIRED_BROWSER_FEATURES.map(({ api }) => builtinCompatPath(api)),
  );

/**
 * The floor today's data gives: Baseline raised by FLOOR_RAISING_FEATURES for
 * the app, and further by PDF_REQUIRED_BROWSER_FEATURES for the PDF viewer.
 */
export const derivedFloor = (): BrowserFloor => {
  const app = raise(
    baselineMinimums(),
    FLOOR_RAISING_FEATURES.map(({ compat }) => compat),
  );
  return { app, pdf: pdfFloorFor(app) };
};

const main = () => {
  const mode = process.argv[2];
  const derived = derivedFloor();
  if (mode === "--write") {
    writeFileSync(BROWSER_FLOOR_PATH, renderFloor(derived));
    return;
  }
  if (mode !== "--check") {
    panic("usage: bun scripts/browser-range.ts --write|--check");
  }
  for (const drift of floorDrift(BROWSER_FLOOR.app, derived.app)) {
    console.log(`note: the pinned floor has ${drift}.`);
  }
};

if (import.meta.main) {
  main();
}
