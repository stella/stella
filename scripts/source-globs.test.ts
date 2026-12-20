import { expect, test } from "bun:test";
import path from "node:path";

import { stagedEntries } from "../packages/scripts/src/git-tracked-paths.ts";
import { trackedPolicyFiles } from "./dated-waiver-tracked-files";
import { ALL_SOURCE_GLOBS, isIgnoredByLint } from "./source-globs";

const LINTED_FILE = /\.[cm]?[jt]sx?$/u;
const SOURCE_GLOBS = ALL_SOURCE_GLOBS.map((glob) => new Bun.Glob(glob));

// Reads the Git index, so it runs in a checkout, not an offloaded copy.
test("every tracked file oxlint lints is in the scanned surface", () => {
  const unreached = trackedPolicyFiles().filter(
    (file) =>
      LINTED_FILE.test(file) &&
      !isIgnoredByLint(file) &&
      !SOURCE_GLOBS.some((glob) => glob.match(file)),
  );
  expect(unreached).toEqual([]);
});

test("an ignore pattern on a directory covers every file below it", () => {
  expect(isIgnoredByLint("apps/web/dist/assets/entry.js")).toBe(true);
  expect(isIgnoredByLint("packages/ui/node_modules/react/index.js")).toBe(true);
  expect(isIgnoredByLint("apps/web/public/prepaint-init.js")).toBe(true);
  // `dist/` names a directory at any depth, never a file.
  expect(isIgnoredByLint("packages/ui/src/dist")).toBe(false);
  expect(isIgnoredByLint("apps/web/src/server.ts")).toBe(false);
  expect(isIgnoredByLint("apps/web/vite.config.ts")).toBe(false);
});

test("every Git submodule is outside the lint surface", () => {
  const links = stagedEntries(path.resolve(import.meta.dirname, "..")).filter(
    ({ mode }) => mode === "160000",
  );
  for (const { path: directory } of links) {
    expect(isIgnoredByLint(`${directory}/src/example.ts`), directory).toBe(
      true,
    );
    expect(
      isIgnoredByLint(`${directory}-sibling/src/example.ts`),
      directory,
    ).toBe(false);
  }
});
