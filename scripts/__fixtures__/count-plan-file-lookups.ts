import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

import { computeChangedFileScope, DEFAULT_DETECTORS } from "../ci-plan-scope";

/** Lookups per function and path during one full plan of this checkout. */
const lookups = new Map<string, number>();
for (const name of ["existsSync", "statSync"] as const) {
  const original = fs[name];
  Object.defineProperty(fs, name, {
    configurable: true,
    value: (...args: unknown[]): unknown => {
      const key = `${name} ${String(args[0])}`;
      lookups.set(key, (lookups.get(key) ?? 0) + 1);
      return Reflect.apply(original, fs, args);
    },
  });
}
// Named imports are bound once, by the first module that loads `node:fs`: the
// planner above or a preload. This points them at the counting functions.
syncBuiltinESMExports();

computeChangedFileScope(
  {
    changedFiles: ["LICENSE"],
    comparisonBase: "",
    scopeUnknown: false,
    eventName: "merge_group",
    suiteDepth: "full",
    heavyOnly: false,
    prTitle: "",
  },
  DEFAULT_DETECTORS,
);

// The last line; the planner prints its own above it.
console.log(
  JSON.stringify({
    paths: lookups.size,
    lookups: [...lookups.values()].reduce((sum, count) => sum + count, 0),
  }),
);
