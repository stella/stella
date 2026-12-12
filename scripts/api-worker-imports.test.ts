import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { valueImportClosure } from "../.oxlint-plugins/case-law-replay-imports.ts";

const root = path.resolve(import.meta.dir, "..");
const runtimeEnv = new Set([
  "apps/api/src/env.ts",
  "apps/api/src/env-telemetry.ts",
]);

// A test can build the worker path from a directory and a bare filename,
// or pass it through a subprocess helper instead of calling Bun.spawn itself.
const fixtures = [
  ...new Bun.Glob("apps/api/src/**/__fixtures__/**/*.ts").scanSync({
    cwd: root,
  }),
];
const workers = new Set<string>();
for (const file of new Bun.Glob("apps/api/src/**/*.test.ts").scanSync({
  cwd: root,
})) {
  const source = readFileSync(path.join(root, file), "utf-8");
  if (!source.includes("spawn")) {
    continue;
  }
  for (const fixture of fixtures) {
    if (source.includes(path.basename(fixture))) {
      workers.add(fixture);
    }
  }
}

test("worker discovery includes the raw resume subprocess", () => {
  expect(
    workers.has("apps/api/src/scripts/__fixtures__/sk-us-raw-resume-worker.ts"),
  ).toBe(true);
});

const entrypoints = [
  "apps/api/src/scripts/complete-sk-us-raw-plan.ts",
  ...workers,
];

test.each(entrypoints)(
  "%s loads without API runtime configuration",
  (entrypoint) => {
    const imports = valueImportClosure({
      root,
      entrypoints: [entrypoint],
      label: entrypoint,
      leaves: runtimeEnv,
    });
    expect([...runtimeEnv].filter((file) => imports.has(file))).toEqual([]);
  },
);
