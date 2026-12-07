import { getCompatibleVersions } from "baseline-browser-mapping";
import { panic } from "better-result";

// The browsers the web app supports: Baseline "widely available" (a feature
// has shipped in every core browser for 30 months). baseline-browser-mapping
// derives the versions from today's date and its release data, so the range
// moves forward on its own; nothing here pins a version. The Vite build target and the built-API check
// (scripts/web-browser-api-check.ts) both read this list.

/** Browser keys as baseline-browser-mapping and MDN compat data name them. */
export const WEB_BROWSERS = [
  "chrome",
  "edge",
  "firefox",
  "safari",
  "safari_ios",
] as const;
export type WebBrowser = (typeof WEB_BROWSERS)[number];

export type WebBrowserMinimum = {
  readonly browser: WebBrowser;
  /** Dotted release number, e.g. "125" or "17.5". */
  readonly version: string;
};

// The Oxc transformer names iOS Safari `ios`.
const BUILD_TARGET_PREFIX: Readonly<Record<WebBrowser, string>> = {
  chrome: "chrome",
  edge: "edge",
  firefox: "firefox",
  safari: "safari",
  safari_ios: "ios",
};

const isWebBrowser = (browser: string): browser is WebBrowser =>
  WEB_BROWSERS.some((known) => known === browser);

const readMinimums = (): readonly WebBrowserMinimum[] => {
  const versions = new Map<WebBrowser, string>();
  for (const { browser, version } of getCompatibleVersions()) {
    if (isWebBrowser(browser)) {
      versions.set(browser, version);
    }
  }
  return WEB_BROWSERS.map((browser) => {
    const version = versions.get(browser);
    if (version === undefined || !/^\d+(?:\.\d+)*$/u.test(version)) {
      return panic(
        `baseline-browser-mapping returned no widely available ${browser} version (got ${String(version)}); update baseline-browser-mapping or fix WEB_BROWSERS.`,
      );
    }
    return { browser, version };
  });
};

/** Minimum version of every supported browser, in WEB_BROWSERS order. */
export const WEB_BROWSER_MINIMUMS: readonly WebBrowserMinimum[] =
  readMinimums();

/** Vite `build.target` for the browser build: syntax lowering only. */
export const WEB_BUILD_TARGET: readonly string[] = WEB_BROWSER_MINIMUMS.map(
  ({ browser, version }) => `${BUILD_TARGET_PREFIX[browser]}${version}`,
);
