import type nodeFs from "node:fs";
import { createRequire } from "node:module";

// Not imported: an import would bind the planner to the original functions.
const fs: typeof nodeFs = createRequire(import.meta.url)("node:fs");

/** Lookups per function and path during one full plan of this checkout. */
const lookups = new Map<string, number>();
// Installed before the planner loads: it binds these functions on import.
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

const { computeChangedFileScope, DEFAULT_DETECTORS } =
  await import("../ci-plan-scope");
computeChangedFileScope(
  {
    changedFiles: ["VERSION"],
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
