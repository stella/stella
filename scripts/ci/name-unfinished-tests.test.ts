import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.join(import.meta.dir, "name-unfinished-tests.sh");
const PROGRAM = "     Running unittests src/lib.rs (target/debug/lib)";
const slow = (name: string) =>
  `test ${name} has been running for over 60 seconds`;

const folder = mkdtempSync(path.join(tmpdir(), "unfinished-tests-"));
afterAll(() => rmSync(folder, { recursive: true }));

const namedIn = (lines: string[]) => {
  const log = path.join(folder, "run.log");
  writeFileSync(log, `${lines.join("\n")}\n`);
  const run = Bun.spawnSync(["bash", SCRIPT, log]);
  expect(run.exitCode).toBe(0);
  return run.stdout.toString().trimEnd();
};

test.each([
  ["a slow test without a result", [PROGRAM, "running 1 test", slow("a")]],
  [
    "a slow test that had started a test program itself",
    [
      PROGRAM,
      "running 1 test",
      slow("a"),
      "running 1 test",
      "test b ... ok",
      "test result: ok. 1 passed; 0 failed;",
    ],
  ],
  [
    "a name that an earlier program finished",
    [PROGRAM, "running 1 test", "test a ... ok", PROGRAM, slow("a")],
  ],
])("names %s", (_, lines) => {
  expect(namedIn(lines)).toBe("Still running: a");
});

test.each([
  ["after a result", "test a ... ok"],
  ["after the result of an expected panic", "test a - should panic ... ok"],
  ["after a failure", "test a ... FAILED"],
])("names nothing %s", (_, result) => {
  expect(namedIn([PROGRAM, "running 1 test", slow("a"), result])).toBe(
    "No test was still running.",
  );
});

test("counts the tests of a run that stopped early", () => {
  expect(namedIn([PROGRAM, "running 3 tests", "test a ... ok"])).toBe(
    "2 of 3 tests have no result; none had run for over 60 seconds.",
  );
});
