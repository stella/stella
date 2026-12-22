// Built-in and web platform APIs newer than the pinned browser floor
// (browser-floor.gen.json) that a gated feature needs. The
// app itself needs nothing above the floor: an API it uses throughout raises
// the floor (FLOOR_RAISING_FEATURES in browser-floor.ts),
// and the boot gate (apps/web/scripts/browser-gate.ts, inlined first in every
// document) shows the update page in a browser below it.
//
// - PDF_REQUIRED_BROWSER_FEATURES: what the viewer needs. loadViewer loads it
//   through loadGatedFeature (gated-feature-loader.ts), which checks them first,
//   and the PDF viewer shows its update state in a browser without them.
//
// scripts/web-browser-api-check.ts holds the list to the built bundle: an
// API newer than the floor may only be used in a chunk a gated loader loads
// and must then be in that loader's list (or reviewed as a false positive),
// and an entry the bundle no longer uses fails, since it would turn people
// away for nothing.

export type RequiredBrowserFeature = {
  /**
   * MDN compat name: `Global`, `Owner.member`, `Owner.prototype.member`, or
   * `singleton.member` for an instance member read on `navigator`,
   * `document`, `crypto`, `performance` or `scheduler`.
   */
  readonly api: string;
  /** The code that needs it. */
  readonly neededBy: string;
};

export const PDF_REQUIRED_BROWSER_FEATURES: readonly RequiredBrowserFeature[] =
  [];

// WebAssembly is already within the app's browser floor, but can be disabled.
export const PDF_RUNTIME_FEATURES = [
  ...PDF_REQUIRED_BROWSER_FEATURES,
  { api: "WebAssembly.instantiate", neededBy: "Darkline" },
];

/** `Global`, `Owner.member`, `Owner.prototype.member` or `singleton.member`. */
export const BROWSER_API_PATH =
  /^[A-Za-z_$][\w$]*(?:\.prototype)?(?:\.[A-Za-z_$][\w$]*)?$/u;

const isObjectLike = (value: unknown): value is object =>
  (typeof value === "object" && value !== null) || typeof value === "function";

/**
 * Whether `global` has `api`: each step but the last is read, the last is
 * tested with `in`, so an accessor is never called on its prototype. The
 * browser gate resolves paths the same way. Never throws.
 */
const hasApi = (api: string, global: object): boolean => {
  const path = api.split(".");
  const last = path.pop() ?? "";
  let value: unknown = global;
  for (const segment of path) {
    value = isObjectLike(value) ? Reflect.get(value, segment) : undefined;
  }
  return isObjectLike(value) && Reflect.has(value, last);
};

/** The APIs of `features` that `global` lacks, in list order. */
export const missingBrowserFeatures = (
  features: readonly RequiredBrowserFeature[],
  global: object = globalThis,
): string[] =>
  features.filter(({ api }) => !hasApi(api, global)).map(({ api }) => api);
