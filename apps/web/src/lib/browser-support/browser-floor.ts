import { panic } from "better-result";

import floor from "./browser-floor.gen.json" with { type: "json" };

// The browsers the web app supports, pinned in git: browser-floor.gen.json
// holds the minimum version of each for the app, and for the PDF viewer (the
// app's floor raised by PDF_REQUIRED_BROWSER_FEATURES). The Vite build
// target, the boot gate's probes and the built-API check
// (scripts/web-browser-api-check.ts) all read it, so the floor only moves
// with a committed change: `bun scripts/browser-range.ts --write` in
// apps/web derives it from compat data. This module reads only the pinned
// file, so the dev server and the image build never load compat data.

/**
 * The supported browsers, keyed as baseline-browser-mapping and MDN compat
 * data name them: the keys of the pinned floor.
 */
export type WebBrowser = keyof typeof floor.app;

const isPinned = (key: string): key is WebBrowser =>
  Object.hasOwn(floor.app, key);

/** The supported browsers, in the pinned floor's order. */
export const WEB_BROWSERS: readonly WebBrowser[] = Object.keys(
  floor.app,
).filter(isPinned);

export type WebBrowserMinimum = {
  readonly browser: WebBrowser;
  /** Dotted release number, e.g. "125" or "17.5". */
  readonly version: string;
};

export type BrowserFloor = {
  readonly app: readonly WebBrowserMinimum[];
  readonly pdf: readonly WebBrowserMinimum[];
};

/**
 * APIs newer than Baseline widely available that the app uses throughout, so
 * they set the floor: each names the gate probe that detects it and the
 * compat data path its first versions come from.
 */
export const FLOOR_RAISING_FEATURES = [
  {
    api: "Iterator",
    compat: "javascript.builtins.Iterator.Iterator",
    reason:
      "Iterator helpers on map, set and generator iterators across apps/web and packages; a bundle scan cannot see receivers held in variables",
  },
  {
    api: "URL.parse",
    compat: "api.URL.parse_static",
    reason: "URL handling across apps/web and packages",
  },
] as const;

const VERSION = /^\d+(?:\.\d+)*$/u;

const readMinimums = (
  versions: unknown,
  scope: string,
): readonly WebBrowserMinimum[] =>
  WEB_BROWSERS.map((browser) => {
    const version: unknown =
      typeof versions === "object" && versions !== null
        ? Reflect.get(versions, browser)
        : undefined;
    if (typeof version !== "string" || !VERSION.test(version)) {
      return panic(
        `browser-floor.gen.json has no ${scope} ${browser} version; run \`bun scripts/browser-range.ts --write\` in apps/web.`,
      );
    }
    return { browser, version };
  });

/** The pinned floor. */
export const BROWSER_FLOOR: BrowserFloor = {
  app: readMinimums(floor.app, "app"),
  pdf: readMinimums(floor.pdf, "pdf"),
};

/** The app's minimum version of every supported browser, in WEB_BROWSERS order. */
export const WEB_BROWSER_MINIMUMS = BROWSER_FLOOR.app;

// The Oxc transformer names iOS Safari `ios`.
const BUILD_TARGET_PREFIX: Readonly<Record<WebBrowser, string>> = {
  chrome: "chrome",
  edge: "edge",
  firefox: "firefox",
  safari: "safari",
  safari_ios: "ios",
};

/** Vite `build.target` for the browser build: syntax lowering only. */
export const WEB_BUILD_TARGET: readonly string[] = WEB_BROWSER_MINIMUMS.map(
  ({ browser, version }) => `${BUILD_TARGET_PREFIX[browser]}${version}`,
);
