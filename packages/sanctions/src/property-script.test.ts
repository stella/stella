import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import manifest from "../package.json";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
const PRELOAD = ["test", "--preload", "@stll/property-testing/preload"];
const SUITES = [
  "src/compact-screening.property.test.ts",
  "src/name-match.property.test.ts",
  "src/flood-screening.test.ts",
  "src/screening-work-bound.test.ts",
];
const NAMED = "src/name-match.property.test.ts";

let directory = "";

beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "sanctions-property-script-"));
  // Stands in for Bun: records its arguments and reports passing tests.
  const bun = path.join(directory, "bun");
  writeFileSync(
    bun,
    '#!/usr/bin/env bash\n{ printf "%s\\0" "$@"; printf "\\n"; } >> "$BUN_CALLS"\necho " $BUN_PASSES pass"\n',
  );
  chmodSync(bun, 0o755);
});

afterAll(() => {
  rmSync(directory, { force: true, recursive: true });
});

type ScriptRunOptions = { command?: string; passes?: number };

/** Runs the manifest's command as `bun run test:property <args>` does. */
const runScript = (
  args: readonly string[],
  {
    command = manifest.scripts["test:property"],
    passes = 1,
  }: ScriptRunOptions = {},
) => {
  const calls = path.join(directory, "calls");
  writeFileSync(calls, "");
  const { exitCode, stderr } = Bun.spawnSync(
    ["sh", "-c", `${command} "$@"`, "sh", ...args],
    {
      cwd: PACKAGE_ROOT,
      env: {
        ...process.env,
        BUN_CALLS: calls,
        BUN_PASSES: String(passes),
        PATH: `${directory}:${process.env["PATH"] ?? panic("PATH is unset")}`,
      },
    },
  );
  return {
    calls: readFileSync(calls, "utf-8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.split("\0").slice(0, -1)),
    exitCode,
    stderr: stderr.toString(),
  };
};

test("without arguments each selected suite runs on its own and must pass a test", () => {
  const run = runScript([]);
  expect(run.stderr).toBe("");
  expect(run.exitCode).toBe(0);
  expect(run.calls).toEqual(SUITES.map((suite) => [...PRELOAD, suite]));

  const empty = runScript([], { passes: 0 });
  expect(empty.exitCode).toBe(1);
  expect(empty.stderr).toContain("reported zero passing tests");
});

test("options alone apply to every suite and to no other test", () => {
  const all = SUITES.map((suite) => `./${suite}`);
  for (const options of [
    ["--timeout", "60000"],
    ["--timeout=60000", "--bail"],
    ["-t", "a title with src/cz.test.ts in it"],
  ]) {
    const run = runScript(options);
    expect(run.stderr).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.calls).toEqual([[...PRELOAD, ...options, ...all]]);
  }
});

test("a named file runs alone, however it is written and wherever it stands", () => {
  const title = ["-t", "matches every .* name"];
  for (const args of [
    [NAMED, ...title],
    [`./${NAMED}`, ...title],
    [...title, NAMED],
  ]) {
    const run = runScript(args);
    expect(run.stderr).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.calls).toEqual([[...PRELOAD, ...title, `./${NAMED}`]]);
  }
});

test("a named file needs no options, and an absolute path stays as written", () => {
  const absolute = path.join(PACKAGE_ROOT, NAMED);
  for (const [args, expected] of [
    [[NAMED], [`./${NAMED}`]],
    [[absolute], [absolute]],
    [
      ["--bail", absolute, NAMED],
      ["--bail", absolute, `./${NAMED}`],
    ],
  ] as const) {
    const run = runScript(args);
    expect(run.stderr).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.calls).toEqual([[...PRELOAD, ...expected]]);
  }
});

test("arguments it cannot place and a selection that misses a suite run nothing", () => {
  for (const [args, message] of [
    [["src/missing.test.ts"], "Not a test file: src/missing.test.ts"],
    [["--bail", "3"], "Not a test file: 3"],
    [["-t"], "-t needs a value"],
  ] as const) {
    const run = runScript(args);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain(message);
    expect(run.calls).toEqual([]);
  }

  const script = `./scripts/test-property.sh ${PRELOAD.slice(1).join(" ")}`;
  for (const args of [[], ["--timeout", "60000"]]) {
    const run = runScript(args, { command: `${script} ${NAMED} --` });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("does not match the explicit suite list");
    expect(run.calls).toEqual([]);
  }
  expect(runScript([], { command: `${script} ${NAMED}` }).exitCode).toBe(2);
});
