// Built-in and web platform APIs newer than the pinned browser floor
// (browser-floor.gen.json) that a gated feature needs. The
// app itself needs nothing above the floor: an API it uses throughout raises
// the floor (FLOOR_RAISING_FEATURES in browser-floor.ts),
// and the boot gate (apps/web/scripts/browser-gate.ts, inlined first in every
// document) shows the update page in a browser below it.
//
// - PDF_REQUIRED_BROWSER_FEATURES: what PDF.js needs. loadPdfjs loads it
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

export const PDF_REQUIRED_BROWSER_FEATURES = [
  { api: "Promise.try", neededBy: "pdfjs-dist (viewer message handler)" },
  { api: "Math.sumPrecise", neededBy: "pdfjs-dist (layout and font sizes)" },
  {
    // PDF.js calls `.getOrInsertComputed()` by name, so a Map cannot be told
    // from a WeakMap: both are required.
    api: "Map.prototype.getOrInsertComputed",
    neededBy: "pdfjs-dist (viewer callbacks, annotation storage)",
  },
  {
    api: "WeakMap.prototype.getOrInsertComputed",
    neededBy:
      "pdfjs-dist (called by name, see Map.prototype.getOrInsertComputed)",
  },
  { api: "Map.prototype.getOrInsert", neededBy: "pdfjs-dist (worker catalog)" },
  {
    api: "WeakMap.prototype.getOrInsert",
    neededBy: "pdfjs-dist (called by name, see Map.prototype.getOrInsert)",
  },
  {
    api: "Uint8Array.fromBase64",
    neededBy: "pdfjs-dist (signature and font data)",
  },
  {
    api: "Uint8Array.prototype.toBase64",
    neededBy: "pdfjs-dist (embedded fonts, signatures)",
  },
  {
    api: "Uint8Array.prototype.toHex",
    neededBy: "pdfjs-dist (worker document fingerprints)",
  },
  {
    api: "Set.prototype.intersection",
    neededBy: "pdfjs-dist (worker named destinations)",
  },
] as const satisfies readonly RequiredBrowserFeature[];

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
