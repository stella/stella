import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { mutantsOf } from "./mutants";
import { readReport, runMutants, withFaultLoaderFirst } from "./run";

const FILES = {
  // Stands for a package preload that compiles its own sources, as the React
  // Compiler's does: whichever loader is registered first gets the module.
  "bunfig.toml": '[test]\npreload = ["./compile.ts"]\n',
  "compile.ts": `
    import { plugin } from "bun";
    import { readFileSync } from "node:fs";
    plugin({
      name: "compile",
      setup: (build) =>
        build.onLoad({ filter: /subject\\.ts$/ }, ({ path }) => ({
          contents: readFileSync(path, "utf-8"),
          loader: "ts",
        })),
    });
  `,
  "subject.ts": `
    export const isAdult = (age: number) => age >= 18;
    export const settle = (ready: boolean) => {
      while (!ready) {}
    };
    export const greeting = (loud: boolean) => (loud ? "HELLO" : "hello");
  `,
  "unused.ts": "export const limit = 5;",
  "leaves.ts": "if (false) process.exit(0);",
  "leaves.test.ts": `
    import { expect, test } from "bun:test";
    test("loads", async () => {
      await import("./leaves");
    });
    test("is never reached", () => expect(1).toBe(1));
  `,
  "subject.test.ts": `
    import { expect, test } from "bun:test";
    import { greeting, isAdult, settle } from "./subject";
    test("adults", () => {
      expect([17, 18].map(isAdult)).toEqual([false, true]);
    });
    test("settles", () => settle(true));
    test("greets", () => expect(greeting(true)).toBeString());
  `,
  "red.test.ts": `
    import { expect, test } from "bun:test";
    test("is red", () => expect(1).toBe(2));
  `,
};

let cwd = "";
beforeAll(async () => {
  cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "planted-faults-")));
  for (const [name, text] of Object.entries(FILES)) {
    await Bun.write(path.join(cwd, name), text);
  }
});
afterAll(() => {
  rmSync(cwd, { force: true, recursive: true });
});

const plant = async (subject: string, tests: string) => {
  const file = path.join(cwd, subject);
  const { results } = await runMutants({
    concurrency: 2,
    cwd,
    minTimeoutMs: 1000,
    mutants: mutantsOf(file, readFileSync(file, "utf-8")),
    tests: [tests],
  });
  return results.map(({ mutant, outcome }) => [
    mutant.operator,
    outcome.type === "noticed"
      ? outcome.by.map((id) => id.split(" > ").at(-1))
      : outcome.type,
  ]);
};

test("tells faults the tests notice from those they miss, and leaves the source alone", async () => {
  expect(await plant("subject.ts", "./subject.test.ts")).toEqual([
    [">= to >", ["adults"]],
    ["number plus 1", ["adults"]],
    ["drop !", "timeout"],
    ["always first branch", "missed"],
    ["always second branch", "missed"],
  ]);
  expect(readFileSync(path.join(cwd, "subject.ts"), "utf-8")).toBe(
    FILES["subject.ts"],
  );
});

test("a module no test loads is not reported as missed", async () => {
  expect(await plant("unused.ts", "./subject.test.ts")).toEqual([
    ["number plus 1", "not-loaded"],
  ]);
});

test("a fault that ends the run early is not reported as missed", async () => {
  expect(await plant("leaves.ts", "./leaves.test.ts")).toEqual([
    ["condition always true", "broken"],
    ["drop statement", "missed"],
    ["number plus 1", "missed"],
  ]);
});

test.each([
  ["", '\n[test]\npreload = ["/l.ts", ]\n'],
  ["[test]\ntimeout = 5", '[test]\npreload = ["/l.ts", ]\ntimeout = 5'],
  ['[test]\npreload = ["./a"]', '[test]\npreload = ["/l.ts", "./a"]'],
])("the fault loader comes first in %j", (config, expected) => {
  expect(withFaultLoaderFirst(config, "/l.ts")).toBe(expected);
});

test("reads a test whose name holds a bracket or a quote", () => {
  expect(
    readReport(
      '<testcase name="a > b &quot;c&quot;" file="x.test.ts"><failure /></testcase>',
    ),
  ).toEqual({ failed: ["x.test.ts >  > a > b &quot;c&quot;"], passed: [] });
});

test("nothing is planted while the tests fail unchanged", async () => {
  expect(
    String(await rejectionOf(plant("subject.ts", "./red.test.ts"))),
  ).toContain("the tests must pass unchanged");
});
