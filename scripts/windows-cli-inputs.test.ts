import { panic } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { isWindowsCliInput } from "./ci-plan-scope";
import { BUILD_SCRIPTS } from "./mcp-app-build-inputs";

const root = path.resolve(import.meta.dirname, "..");
const PREPARATION = "packages/scripts/src/prepare-cli-runtime.ts";
const LAUNCH = /"bun",\s*"((?:apps|packages|scripts)\/[^"]+\.ts)"/gu;

/** The scripts that prepare the build, and every script they start. */
const launchedScripts = () => {
  const found = new Set([PREPARATION, ...BUILD_SCRIPTS]);
  for (const script of found) {
    const source = readFileSync(path.join(root, script), "utf-8");
    for (const [, launched] of source.matchAll(LAUNCH)) {
      found.add(launched ?? panic("A launch names no script"));
    }
  }
  return [...found];
};

const importedFiles = async (entrypoints: readonly string[]) => {
  const built = await Bun.build({
    entrypoints: entrypoints.map((file) => path.join(root, file)),
    target: "bun",
    metafile: true,
    throw: false,
    plugins: [
      {
        // Generated files need not exist here; their generators are followed.
        name: "generated-files",
        setup: (build) => {
          build.onResolve({ filter: /\/generated\//u }, ({ path: file }) => ({
            path: file,
            external: true,
          }));
        },
      },
    ],
  });
  if (!built.success || built.metafile === undefined) {
    return panic("The Windows CLI build did not resolve", built.logs);
  }
  return Object.keys(built.metafile.inputs)
    .map((file) => repoRelativePath(root, path.resolve(file)))
    .filter((file) => !file.includes("node_modules/"));
};

test("every file the Windows CLI build runs or compiles selects it", async () => {
  const scripts = launchedScripts();
  expect(scripts).toContain("apps/api/scripts/export-capability-catalog.ts");
  // An API generator loads the whole API as data; only the script itself is
  // part of the build.
  const followed = scripts.filter((file) => !file.startsWith("apps/api/"));
  const files = new Set([
    ...scripts,
    ...(await importedFiles(["packages/cli/src/cli.ts", ...followed])),
  ]);
  expect(files.size).toBeGreaterThan(100);
  expect([...files].filter((file) => !isWindowsCliInput(file))).toEqual([]);
});
