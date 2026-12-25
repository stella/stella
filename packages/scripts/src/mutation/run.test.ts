import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { mutantsOf } from "./mutants";
import { runMutants, withFaultLoaderFirst } from "./run";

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
    export const greeting = (loud: boolean) => (loud ? "HELLO" : "hello");
  `,
  "hangs.ts": `
    export const settle = (ready: boolean) => {
      while (!ready) {}
    };
  `,
  "hangs.test.ts": `
    import { test } from "bun:test";
    import { settle } from "./hangs";
    test("settles", () => settle(true));
  `,
  "waits.ts": `
    export const settled = (ready: boolean) =>
      ready ? Promise.resolve(1) : new Promise<number>(() => {});
  `,
  "waits.test.ts": `
    import { expect, test } from "bun:test";
    import { settled } from "./waits";
    test("settles within its own limit", async () => {
      expect(await settled(true)).toBe(1);
    }, 500);
  `,
  "gives-up.ts": `
    export const read = (late: boolean) =>
      late
        ? Promise.reject(new DOMException("too late", "TimeoutError"))
        : Promise.resolve("read");
  `,
  "gives-up.test.ts": `
    import { expect, test } from "bun:test";
    import { read } from "./gives-up";
    test("reads in time", async () => {
      expect(await read(false)).toBe("read");
    });
  `,
  "unused.ts": "export const limit = 5;",
  "branches.ts": [
    "export const fee = (hours: number) => {",
    "  if (hours > 0) {",
    "    return hours * 100;",
    "  }",
    "  const none = [];",
    "  none.push(hours);",
    "  return none.length * 7;",
    "};",
  ].join("\n"),
  "branches.test.ts": `
    import { expect, test } from "bun:test";
    import { fee } from "./branches";
    test("charges hours", () => expect(fee(2)).toBe(200));
  `,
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
    import { greeting, isAdult } from "./subject";
    test("adults", () => {
      expect([17, 18].map(isAdult)).toEqual([false, true]);
    });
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

const plant = async (
  subject: string,
  tests: string,
  limits: { readonly minTimeoutMs?: number } = {},
) => {
  const file = path.join(cwd, subject);
  const { results } = await runMutants({
    concurrency: 2,
    cwd,
    ...limits,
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
    ["always first branch", "missed"],
    ["always second branch", "missed"],
  ]);
  expect(readFileSync(path.join(cwd, "subject.ts"), "utf-8")).toBe(
    FILES["subject.ts"],
  );
});

// timeout: the fault hangs its run, and a run that times out is tried again with more time.
test("a fault that hangs the tests is a timeout and not a noticed fault", async () => {
  expect(
    await plant("hangs.ts", "./hangs.test.ts", { minTimeoutMs: 1000 }),
  ).toEqual([["drop !", "timeout"]]);
}, 20_000);

test("a test that runs into its own limit has not noticed the fault", async () => {
  expect(await plant("waits.ts", "./waits.test.ts")).toEqual([
    ["always first branch", "missed"],
    ["always second branch", "timeout"],
    ["number plus 1", ["settles within its own limit"]],
  ]);
});

test("a timeout error the module itself throws is noticed", async () => {
  expect(await plant("gives-up.ts", "./gives-up.test.ts")).toEqual([
    ["always first branch", ["reads in time"]],
    ["always second branch", "missed"],
  ]);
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

test("counting coverage plants nothing on a line no test runs", async () => {
  const file = path.join(cwd, "branches.ts");
  const { hits, notRun, results } = await runMutants({
    concurrency: 2,
    coverage: true,
    cwd,
    mutants: mutantsOf(file, readFileSync(file, "utf-8")),
    tests: ["./branches.test.ts"],
  });
  expect(hits.get(file)?.get(7)).toBe(0);
  expect([...new Set(notRun.map(({ line }) => line))]).toEqual([6, 7]);
  expect([...new Set(results.map(({ mutant }) => mutant.line))]).toEqual([
    2, 3,
  ]);
});

test("a sample says which faults it left out", async () => {
  const file = path.join(cwd, "subject.ts");
  const mutants = mutantsOf(file, readFileSync(file, "utf-8"));
  const { notTried, results } = await runMutants({
    concurrency: 2,
    cwd,
    every: 3,
    mutants,
    tests: ["./subject.test.ts"],
  });
  expect(results.map(({ mutant }) => mutant)).toEqual(
    mutants.filter((_, index) => index % 3 === 0),
  );
  expect(notTried).toEqual(mutants.filter((_, index) => index % 3 !== 0));
});

test("nothing is planted while the tests fail unchanged", async () => {
  expect(
    String(await rejectionOf(plant("subject.ts", "./red.test.ts"))),
  ).toContain("the tests must pass unchanged");
});
