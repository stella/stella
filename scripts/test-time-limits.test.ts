import { panic } from "better-result";
import { expect, test } from "bun:test";
import {
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  executeGate,
  readChangedSource,
  renderReport,
  REPEATED_IN_PROCESS_SEED,
  reportExitCode,
  runOnce,
  type Target,
} from "./flake-gate";
import { slowChangedTests } from "./test-time-limits";

const RUNNER_MS = 5000;

type SlowOptions = {
  source: string;
  times: readonly number[];
  name?: string;
  line?: number;
  base?: string;
};

const slow = ({ source, times, name = "adds", line = 1, base }: SlowOptions) =>
  slowChangedTests({
    file: "a.test.ts",
    source,
    base,
    runnerMs: RUNNER_MS,
    runs: times.map((ms) => [{ name, line, ms }]),
  });

test("a test is near its limit only when every run is", () => {
  const source = 'test("adds", () => {});';
  expect(slow({ source, times: [2600, 2501] })).toEqual([
    { name: "adds", ms: 2501, limitMs: RUNNER_MS },
  ]);
  expect(slow({ source, times: [2600, 2500] })).toEqual([]);
  expect(slow({ source, times: [4900] })).toEqual([]);
  // The second run did not pass it: that is a failure, not a slow test.
  expect(
    slowChangedTests({
      file: "a.test.ts",
      source,
      base: undefined,
      runnerMs: RUNNER_MS,
      runs: [[{ name: "adds", line: 1, ms: 4000 }], []],
    }),
  ).toEqual([]);
});

test.each([
  ['test("adds", () => {}, 8000);', 8000],
  ['test("adds", { timeout: 8000 }, () => {});', 8000],
  ['test("adds", { retry: 0 }, () => {});', RUNNER_MS],
  ['test("adds", run);', RUNNER_MS],
  ['test("adds", withFixture(run), 8000);', 8000],
  [
    'const S = 1000; const LIMIT = 4 * S + 500; test("adds", run, LIMIT);',
    4500,
  ],
  ['setDefaultTimeout(7000); test("adds", () => {});', 7000],
  ['jest.setTimeout(7000); test("adds", () => {});', 7000],
  ['test.skipIf(false)("adds", () => {}, 8000);', 8000],
  ['test.each([1])("a%s", () => {}, 8000);', 8000],
  [`test.each\`a\n\${1}\`("a$a", () => {}, 8000);`, 8000],
  ["test(nameOf(row), () => {}, 8000);", 8000],
] as const)("the limit is the test's own: %s", (source, limitMs) => {
  const above = limitMs / 2 + 1;
  expect(slow({ source, times: [above, above] })).toEqual([
    { name: "adds", ms: above, limitMs },
  ]);
  expect(slow({ source, times: [limitMs / 2, limitMs / 2] })).toEqual([]);
});

test.each([
  'import { LIMIT } from "./limits"; test("adds", () => {}, LIMIT);',
  'const LIMIT = 30_000; test("adds", () => {}, LIMIT); const f = () => { const LIMIT = 9; };',
  'const LIMIT = 30_000; test("adds", () => {}, LIMIT); const f = (LIMIT) => LIMIT;',
  'const A = B; const B = A; test("adds", () => {}, A);',
  'test("adds", { ...options }, () => {});',
  'test("adds", ...rest, () => {});',
  'setDefaultTimeout(limitFor("adds")); test("adds", () => {});',
  'setDefaultTimeout(60_000); test("adds", () => {}); afterAll(() => setDefaultTimeout(9));',
  'test("adds", () => {}); setDefaultTimeout(9);',
])(
  "a limit the file does not state plainly is named, not judged: %s",
  (source) => {
    expect(slow({ source, times: [4000, 4000] })).toEqual([
      { name: "adds", ms: 4000, limitMs: undefined },
    ]);
  },
);

const BODY = "() => {\n  work(1, 2);\n}";
const SLOW = `test("adds", ${BODY});`;

test.each([
  ["left alone", `${SLOW}\ntest("added", () => {});`, 1],
  ["laid out anew", 'test(\n  "adds",\n  () => { work(1, 2,); },\n);', 1],
  ["commented", `test("adds", () => {\n  // Adds.\n  work(1, 2);\n});`, 1],
  ["moved into a group", `describe("group", () => {\n  ${SLOW}\n});`, 2],
  ["renamed", `test("sums", ${BODY});`, 1],
])("a test that is only %s is unchanged", (_name, source, line) => {
  const name = source.includes("sums") ? "sums" : "adds";
  const options = { source, name, line, times: [4000, 4000] };
  expect(slow({ ...options, base: SLOW })).toEqual([]);
  expect(slow({ ...options, base: "" })).toHaveLength(1);
});

test("a table that gains a case leaves its test unchanged", () => {
  const table = (rows: string) => `test.each(${rows})("a%s", ${BODY});`;
  const options = { source: table("[1, 2]"), name: "a1", times: [4000, 4000] };
  expect(slow({ ...options, base: table("[1]") })).toEqual([]);
});

test("the line tells apart tests that share a name or a pattern", () => {
  const base = `test.each(rows)("%s", () => one());
describe("a", () => { test("works", () => two()); });`;
  const source = `${base}
describe("b", () => { test("works", () => three()); });`;
  const options = { source, base, name: "works", times: [4000, 4000] };
  expect(slow({ ...options, line: 2 })).toEqual([]);
  expect(slow({ ...options, line: 3 })).toHaveLength(1);
  // A line that holds another test says nothing about this one.
  expect(slow({ ...options, base: "", name: "other", line: 3 })).toEqual([]);
});

test("a run reads its times from the report, not from what a test prints", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "test-time-limits-"));
  try {
    writeFileSync(
      path.join(directory, "a.test.ts"),
      `import { describe, test } from "bun:test";

describe("group", () => {
  test("adds", async () => {
    process.stdout.write("(pass) group > adds [0.01ms]\\n");
    await Bun.sleep(40);
  });
  test.each([1, 2])("row %s", async () => {
    await Bun.sleep(40);
  });
  test.skip("skipped", () => {});
});
`,
    );
    const outcome = await runOnce({
      target: {
        file: "a.test.ts",
        cwd: directory,
        env: {},
        runner: "bun",
        command: [process.execPath, "test", "./a.test.ts"],
      },
      seed: REPEATED_IN_PROCESS_SEED,
      timeoutMs: 60_000,
    });
    const times =
      outcome.type === "executed" ? (outcome.passedTests ?? []) : [];
    // This seed runs the file twice in one process.
    expect(
      times.map(({ name, line }) => `${String(line)} ${name}`).toSorted(),
    ).toEqual(["4 adds", "4 adds", "8 row 1", "8 row 1", "8 row 2", "8 row 2"]);
    for (const { ms } of times) {
      expect(ms).toBeGreaterThanOrEqual(39);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

const target: Target = {
  file: "a.test.ts",
  cwd: "/fixture",
  env: {},
  runner: "bun",
  command: ["bun", "test", "--timeout", "8000", "./a.test.ts"],
};

type GateOptions = { ms: number | undefined; base?: string; source?: string };

const gate = async ({
  ms,
  base,
  source = 'test("adds", () => {});',
}: GateOptions) =>
  await executeGate({
    targets: [target],
    skipped: [],
    readSource: async () => ({ source, base }),
    run: async () => ({
      type: "executed",
      passed: true,
      status: 0,
      ranTests: true,
      failedTests: [],
      passedTests:
        ms === undefined ? undefined : [{ name: "adds", line: 1, ms }],
    }),
  });

test("the gate fails on a changed test near its limit and reads its runner's limit", async () => {
  const near = await gate({ ms: 4001 });
  expect(near.results.at(0)?.slowTests).toEqual([
    { name: "adds", ms: 4001, limitMs: 8000 },
  ]);
  expect(renderReport(near)).toContain("1 test near the time limit");
  expect(reportExitCode(near, true)).toBe(1);
  expect(reportExitCode(near, false)).toBe(0);
  expect(reportExitCode(await gate({ ms: 4000 }), true)).toBe(0);
  expect(
    reportExitCode(
      await gate({ ms: 4001, base: 'test("adds", () => {});' }),
      true,
    ),
  ).toBe(0);
});

test("the gate says when it could not check a limit", async () => {
  const unread = await gate({
    ms: 4001,
    source: 'test("adds", () => {}, limit());',
  });
  expect(renderReport(unread)).toContain("its limit was not checked");
  expect(reportExitCode(unread, true)).toBe(0);
  const untimed = await gate({ ms: undefined });
  expect(untimed.errors).toHaveLength(1);
  expect(reportExitCode(untimed, true)).toBe(1);
});

test("a file whose source cannot be read leaves the other results", async () => {
  const report = await executeGate({
    targets: [target, { ...target, file: "b.test.ts" }],
    skipped: [],
    readSource: async (file) =>
      file === "a.test.ts"
        ? panic("unreadable")
        : { source: 'test("adds", () => {});', base: undefined },
    run: async () => ({
      type: "executed",
      passed: true,
      status: 0,
      ranTests: true,
      failedTests: [],
      passedTests: [{ name: "adds", line: 1, ms: 4001 }],
    }),
  });
  expect(report.errors).toEqual([expect.stringContaining("a.test.ts: ")]);
  expect(report.results.map(({ slowTests }) => slowTests?.length)).toEqual([
    undefined,
    1,
  ]);
  expect(reportExitCode(report, true)).toBe(1);
});

test("a test file is read as it was at the base, under its old name if it moved", async () => {
  const repository = realpathSync(
    mkdtempSync(path.join(tmpdir(), "test-time-limits-git-")),
  );
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
      ].concat(args),
      { cwd: repository },
    );
    expect({ args, code: result.exitCode }).toEqual({ args, code: 0 });
  };
  const write = (file: string, text: string) =>
    writeFileSync(path.join(repository, file), text);
  const commit = (message: string) => {
    git("add", "--all");
    git("commit", "--quiet", "--no-verify", "-m", message);
  };
  const body = (name: string) =>
    Array.from({ length: 40 }, (_, line) => `${name} ${line};\n`).join("");
  try {
    git("init", "--quiet", "--initial-branch=main");
    write("moved.test.ts", body("moved"));
    write("reused.test.ts", body("reused"));
    write("same.test.ts", body("same"));
    commit("base");
    git("checkout", "--quiet", "-b", "change");
    renameSync(
      path.join(repository, "moved.test.ts"),
      path.join(repository, "after.test.ts"),
    );
    renameSync(
      path.join(repository, "reused.test.ts"),
      path.join(repository, "other.test.ts"),
    );
    write("reused.test.ts", body("fresh"));
    write("same.test.ts", `${body("same")}more;\n`);
    write("new.test.ts", "new;\n");
    commit("change");

    const read = readChangedSource("main", repository);
    const base = async (file: string) => (await read(file)).base;
    expect(await base("after.test.ts")).toBe(body("moved"));
    expect(await base("reused.test.ts")).toBe(body("reused"));
    expect(await base("same.test.ts")).toBe(body("same"));
    expect(await base("new.test.ts")).toBeUndefined();
    expect((await read("same.test.ts")).source).toEndWith("more;\n");
  } finally {
    rmSync(repository, { force: true, recursive: true });
  }
});
