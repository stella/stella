import { expect, test } from "bun:test";

import {
  BROWSER_API_PATH,
  missingBrowserFeatures,
  PDF_REQUIRED_BROWSER_FEATURES,
} from "./required-browser-features";

const feature = (api: string) => ({ api, neededBy: "test" });
const noop = () => undefined;

test("this runtime has every required API", () => {
  expect(missingBrowserFeatures(PDF_REQUIRED_BROWSER_FEATURES)).toEqual([]);
});

test("finds a missing global, static and prototype member without throwing", () => {
  const browser = {
    Promise: Object.assign(noop, { try: noop }),
    Math: {},
    Map: Object.assign(noop, { prototype: { getOrInsert: noop } }),
    // A global that is not a function or object stops the path.
    Iterator: 1,
  };
  expect(
    missingBrowserFeatures(
      [
        "Promise.try",
        "Math.sumPrecise",
        "Map.prototype.getOrInsert",
        "Map.prototype.getOrInsertComputed",
        "Iterator.prototype.toArray",
        "Temporal",
        "Temporal.Instant",
      ].map(feature),
      browser,
    ),
  ).toEqual([
    "Math.sumPrecise",
    "Map.prototype.getOrInsertComputed",
    "Iterator.prototype.toArray",
    "Temporal",
    "Temporal.Instant",
  ]);
});

test("presence decides, as in the boot gate, and no accessor runs", () => {
  let accessorReads = 0;
  const prototype = {};
  Object.defineProperty(prototype, "value", {
    get: () => {
      accessorReads += 1;
      return 1;
    },
  });
  expect(
    missingBrowserFeatures(
      [feature("Math.sumPrecise"), feature("Probe.prototype.value")],
      { Math: { sumPrecise: 1 }, Probe: Object.assign(noop, { prototype }) },
    ),
  ).toEqual([]);
  expect(accessorReads).toBe(0);
});

test("every entry is an MDN path, once", () => {
  const apis = PDF_REQUIRED_BROWSER_FEATURES.map(({ api }) => api);
  expect(apis.filter((api) => !BROWSER_API_PATH.test(api))).toEqual([]);
  expect(new Set(apis).size).toBe(apis.length);
});
