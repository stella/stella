import { expect, test } from "bun:test";
import path from "node:path";

import {
  containsJsxTag,
  sourceFileIndex,
} from "@stll/scripts/src/source-file-index";
import { walk } from "@stll/scripts/src/syntax-tree";

const SOURCE_ROOT = import.meta.dirname;
const E2E_UNIT_ROOT = path.resolve(SOURCE_ROOT, "../e2e/unit");
const DIRECT_GLOB = ["new Bun.", "Glob"].join("");
const DIRECT_DIRECTORY_WALK = ["readdir", "Sync("].join("");
const IDENTIFIER_START_FIXTURE =
  "__fixtures__/inventory-prefilter/identifier-starts.tsx";

test("repository inventory tests use the shared source file index", () => {
  const directScanners = sourceFileIndex(SOURCE_ROOT)
    .filter(({ relativePath }) =>
      /(?:inventory|census)\.test\.tsx?$/u.test(relativePath),
    )
    .filter(
      ({ sourceText }) =>
        sourceText.includes(DIRECT_GLOB) ||
        sourceText.includes(DIRECT_DIRECTORY_WALK),
    )
    .map(({ relativePath }) => relativePath);

  expect(directScanners).toEqual([]);
});

test("repository inventory JSX prefilters accept every file containing JSX", () => {
  const fixture = sourceFileIndex(SOURCE_ROOT).find(
    ({ relativePath }) => relativePath === IDENTIFIER_START_FIXTURE,
  );
  expect(fixture).toBeDefined();
  if (fixture === undefined) {
    return;
  }

  let containsJsxElement = false;
  walk(fixture.sourceFile().program, (node) => {
    if (node.type === "JSXElement") {
      containsJsxElement = true;
      return "skip-children";
    }
    return undefined;
  });

  expect(containsJsxElement).toBe(true);
  expect(fixture.sourceText).not.toMatch(/<[A-Za-z_$]/u);
  expect(containsJsxTag(fixture.sourceText)).toBe(true);
});

// Each pattern is split so this guard does not match its own source.
const TREE_READS = [
  ["sourceFile", "Index("],
  ["new Bun.", "Glob"],
  ["readdir", "Sync("],
].map((parts) => parts.join(""));
const AST_PARSES = [
  [".source", "File()"],
  ["parse", "Source("],
  ["create", "SourceFile("],
  ["parse", "Sync("],
].map((parts) => parts.join(""));
const TREE_SCAN_BUDGET = ["SOURCE_TREE_SCAN", "_TIMEOUT_MS"].join("");
// These read a whole tree but parse only the files that a text prefilter or a
// narrow glob admits. Times are the slowest of three CI runs on 2026-12-02.
const PREFILTERED_SCANS = new Map<string, string>([
  ["components/chat/chat-turn-status.census.test.ts", "302 ms"],
  ["lib/workspace-realtime.contracts.test.ts", "210 ms"],
  [
    "features/case-law/components/case-viewer/analysis/use-lazy-decision-analysis.test.ts",
    "116 ms",
  ],
  ["components/inspector/new-chat-scope.test.ts", "10 ms"],
  ["components/selection-toolbar-hosts.test.ts", "6 ms"],
  ["components/viewer/viewer-coverage.test.ts", "2 ms"],
  ["source-file-index-usage.test.ts", "parses one fixture"],
]);

test("tests that parse a whole source tree declare the shared scan budget", () => {
  const scanners = [
    ...sourceFileIndex(SOURCE_ROOT).map((entry) => ({
      key: entry.relativePath,
      sourceText: entry.sourceText,
    })),
    ...sourceFileIndex(E2E_UNIT_ROOT).map((entry) => ({
      key: `e2e/unit/${entry.relativePath}`,
      sourceText: entry.sourceText,
    })),
  ].filter(
    ({ key, sourceText }) =>
      /\.test\.tsx?$/u.test(key) &&
      TREE_READS.some((read) => sourceText.includes(read)) &&
      AST_PARSES.some((parse) => sourceText.includes(parse)),
  );
  const keys = new Set(scanners.map(({ key }) => key));

  expect(
    scanners
      .filter(
        ({ key, sourceText }) =>
          !PREFILTERED_SCANS.has(key) && !sourceText.includes(TREE_SCAN_BUDGET),
      )
      .map(({ key }) => key),
  ).toEqual([]);
  expect([...PREFILTERED_SCANS.keys()].filter((key) => !keys.has(key))).toEqual(
    [],
  );
});
