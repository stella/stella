import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript6";

import { valueImportClosure } from "../.oxlint-plugins/case-law-replay-imports.ts";

const root = path.resolve(import.meta.dir, "..");
const validators = ["createEnv", "secretExampleInvariantViolation"];

const validatesOnLoad = (node: ts.Node): boolean => {
  if (ts.isFunctionLike(node)) {
    return false;
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    if (ts.isIdentifier(name) && validators.includes(name.text)) {
      return true;
    }
  }
  return ts.forEachChild(node, validatesOnLoad) ?? false;
};

const apiModules = new Bun.Glob(
  "apps/api/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
);
const runtimeEnv = new Set<string>();
for (const file of apiModules.scanSync({ cwd: root })) {
  const source = readFileSync(path.join(root, file), "utf-8");
  if (
    validators.some((name) => source.includes(name)) &&
    validatesOnLoad(ts.createSourceFile(file, source, ts.ScriptTarget.Latest))
  ) {
    runtimeEnv.add(file);
  }
}

test.each(validators)("%s counts only in module scope", (name) => {
  const detects = (source: string) =>
    validatesOnLoad(
      ts.createSourceFile("worker.ts", source, ts.ScriptTarget.Latest),
    );
  expect(detects(`export const settings = ${name} ({});`)).toBe(true);
  expect(detects(`export const load = () => ${name}({});`)).toBe(false);
  expect(detects(`const text = "${name}(";`)).toBe(false);
});

test("runtime validation discovery includes the API, base and telemetry modules", () => {
  expect(runtimeEnv.size).toBeGreaterThan(0);
  for (const file of ["env.ts", "env-base.ts", "env-telemetry.ts"]) {
    expect(runtimeEnv).toContain(`apps/api/src/${file}`);
  }
});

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
