import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { apiTestPreloadFiles } from "./test-preloads";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const API_TEST_TREE = "apps/api/src/tests/";
const MODULE = /\.[cm]?[jt]sx?$/u;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
/** Files that run commands; prose (Markdown) only describes them. */
const COMMAND_FILE = /\.(?:[cm]?[jt]sx?|json|ya?ml|sh|toml)$/u;
const FLAG = "--preload";
const BEFORE_VALUE = new Set(['"', "'", "`", ",", " ", "\t", "\n", "=", "\\"]);
const AFTER_VALUE = new Set([
  '"',
  "'",
  "`",
  ",",
  " ",
  "\t",
  "\n",
  ")",
  "\\",
  ";",
]);

/**
 * The module path written literally after each `--preload` in `text`, in a
 * shell command or an argument array; a computed path (a registry entry, a
 * `path.join`, a `${...}`) or a package specifier is skipped.
 */
const literalPreloads = (text: string): string[] => {
  const preloads: string[] = [];
  let flag = text.indexOf(FLAG);
  while (flag !== -1) {
    let start = flag + FLAG.length;
    while (start < text.length && BEFORE_VALUE.has(text.charAt(start))) {
      start += 1;
    }
    let end = start;
    while (end < text.length && !AFTER_VALUE.has(text.charAt(end))) {
      end += 1;
    }
    const value = text.slice(start, end);
    if (MODULE.test(value) && !value.includes("$")) {
      preloads.push(value);
    }
    flag = text.indexOf(FLAG, end);
  }
  return preloads;
};

type PreloadCheckOptions = {
  /** Repository-relative file the command is written in. */
  file: string;
  preload: string;
  exists: (repoRelativePath: string) => boolean;
  registered: ReadonlySet<string>;
};

/**
 * Why a literal preload disagrees with the registry, or null. A command runs
 * from its file's directory, the repository root or `apps/api`; a preload
 * none of them resolves is stale, unless a test writes it as fixture text.
 */
const preloadDisagreement = ({
  file,
  preload,
  exists,
  registered,
}: PreloadCheckOptions): string | null => {
  const resolved = [path.dirname(file), ".", "apps/api"]
    .map((base) => path.posix.normalize(path.posix.join(base, preload)))
    .filter((candidate) => exists(candidate));
  if (resolved.length === 0) {
    return TEST_FILE.test(file) ? null : `${file}: ${preload} names no file`;
  }
  const unregistered = resolved.filter(
    (candidate) =>
      candidate.startsWith(API_TEST_TREE) && !registered.has(candidate),
  );
  return unregistered.length === 0
    ? null
    : `${file}: ${preload} is an API test module but not a registered preload (apps/api/scripts/test-preloads.ts)`;
};

describe("API test preload registry", () => {
  const registered = new Set([
    "apps/api/src/tests/setup-env.ts",
    "apps/api/scripts/corpus-engine-test-env.ts",
  ]);
  const existing = new Set([
    ...registered,
    "apps/api/src/tests/helpers/fixture-env.ts",
    "scripts/offline-network-preload.ts",
  ]);
  const check = (file: string, preload: string) =>
    preloadDisagreement({
      file,
      preload,
      exists: (candidate) => existing.has(candidate),
      registered,
    });

  test("reads the literal preloads of shell commands and argument arrays", () => {
    expect(
      literalPreloads(
        "bun --preload ./src/tests/setup-env.ts --preload=./scripts/corpus-engine-test-env.ts gate.ts",
      ),
    ).toEqual([
      "./src/tests/setup-env.ts",
      "./scripts/corpus-engine-test-env.ts",
    ]);
    expect(
      literalPreloads(`[\n  "--preload",\n  "./src/tests/setup-env.ts",\n]`),
    ).toEqual(["./src/tests/setup-env.ts"]);
    expect(
      literalPreloads(
        '["--preload", API_TEST_PRELOADS.environment, "x.test.ts"], "--preload @stll/property-testing/preload", "--preload $PRELOAD.ts"',
      ),
    ).toEqual([]);
  });

  test("refuses a stale path and an unregistered API test module", () => {
    expect(check("apps/api/package.json", "./src/tests/renamed-env.ts")).toBe(
      "apps/api/package.json: ./src/tests/renamed-env.ts names no file",
    );
    expect(
      check(".github/workflows/gate.yml", "./src/tests/helpers/fixture-env.ts"),
    ).toContain("not a registered preload");
    expect(check("apps/api/package.json", "./src/tests/setup-env.ts")).toBe(
      null,
    );
    expect(
      check(".github/workflows/gate.yml", "./apps/api/src/tests/setup-env.ts"),
    ).toBe(null);
    expect(
      check(
        "packages/heic/package.json",
        "../../scripts/offline-network-preload.ts",
      ),
    ).toBe(null);
    // Fixture text in a test names no real file.
    expect(check("scripts/flake-gate.test.ts", "./preload.ts")).toBe(null);
  });

  test("every literal preload in the repository agrees with the registry", () => {
    const listed = Bun.spawnSync({
      cmd: ["git", "grep", "-l", "-z", "-e", FLAG],
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (listed.exitCode !== 0) {
      panic(`git grep failed: ${listed.stderr.toString()}`);
    }
    const files = listed.stdout
      .toString()
      .split("\0")
      .filter((file) => COMMAND_FILE.test(file));
    const preloads = apiTestPreloadFiles();

    expect(files.length).toBeGreaterThan(0);
    expect(
      files.flatMap((file) =>
        literalPreloads(readFileSync(path.join(repoRoot, file), "utf-8"))
          .map((preload) =>
            preloadDisagreement({
              file,
              preload,
              exists: (candidate) => existsSync(path.join(repoRoot, candidate)),
              registered: preloads,
            }),
          )
          .filter((finding) => finding !== null),
      ),
    ).toEqual([]);
  });
});
