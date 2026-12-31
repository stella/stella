import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { type JunitTestCase, parseJunitTestCases } from "./junit-test-cases";

// The report comes from a real `bun test` run, so a change in Bun's JUnit
// format fails here rather than in the runners that read it.
const FIXTURE = `import { describe, expect, test } from "bun:test";

test("top level <a> & \\"quoted\\" 'single'", () => {
  expect(1).toBe(1);
});

describe("outer", () => {
  describe("inner > (x)", () => {
    test("nested test", () => {
      expect(1).toBe(1);
    });
  });
  test.skip("skipped one", () => {
    expect(1).toBe(1);
  });
  test.todo("todo one");
  test.each(["p", "q"])("each %s", () => {
    expect(1).toBe(1);
  });
});

describe("d → model's", () => {
  test("line\\nbreak", () => {
    expect(1).toBe(1);
  });
});

test.skipIf(true)("skip if true", () => {
  expect(1).toBe(1);
});
`;

let directory = "";

const runBunTest = async (args: readonly string[]): Promise<string> => {
  const report = path.join(directory, `${String(Bun.nanoseconds())}.xml`);
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      ...args,
      "--reporter=junit",
      `--reporter-outfile=${report}`,
    ],
    { cwd: directory, stdout: "ignore", stderr: "pipe" },
  );
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({
    code: 0,
    stderr: "",
  });
  return readFileSync(report, "utf-8");
};

beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "junit-test-cases-"));
  writeFileSync(path.join(directory, "names.test.ts"), FIXTURE);
  writeFileSync(
    path.join(directory, "second.test.ts"),
    `import { describe, expect, test } from "bun:test";
describe("second file", () => {
  test("second test", () => {
    expect(1).toBe(1);
  });
});
`,
  );
  writeFileSync(path.join(directory, "empty.test.ts"), "export {};\n");
});

afterAll(() => {
  rmSync(directory, { force: true, recursive: true });
});

const byName = (cases: readonly JunitTestCase[]) =>
  Object.fromEntries(
    cases.map(({ file, fullName, skipped }) => [
      fullName,
      { file, fullName, skipped },
    ]),
  );

test("reads each test's own name, the line that registers it and its time", async () => {
  const cases = parseJunitTestCases(await runBunTest(["./names.test.ts"]));
  const lines = FIXTURE.split("\n");

  expect(cases.length).toBeGreaterThan(0);
  for (const { name, line, ms, skipped } of cases) {
    const [word] = /^\w+/u.exec(name) ?? [];
    expect(lines[(line ?? 0) - 1]).toContain(word ?? name);
    expect(skipped || (ms !== undefined && ms >= 0)).toBe(true);
  }
});

test("reads each test's describe path, decoded name, file and skip state from Bun's report", async () => {
  const cases = parseJunitTestCases(await runBunTest(["./names.test.ts"]));

  expect(byName(cases)).toEqual({
    "top level <a> & \"quoted\" 'single'": {
      file: "names.test.ts",
      fullName: "top level <a> & \"quoted\" 'single'",
      skipped: false,
    },
    "outer inner > (x) nested test": {
      file: "names.test.ts",
      fullName: "outer inner > (x) nested test",
      skipped: false,
    },
    "outer skipped one": {
      file: "names.test.ts",
      fullName: "outer skipped one",
      skipped: true,
    },
    "outer todo one": {
      file: "names.test.ts",
      fullName: "outer todo one",
      skipped: true,
    },
    "outer each p": {
      file: "names.test.ts",
      fullName: "outer each p",
      skipped: false,
    },
    "outer each q": {
      file: "names.test.ts",
      fullName: "outer each q",
      skipped: false,
    },
    "d → model's line\nbreak": {
      file: "names.test.ts",
      fullName: "d → model's line\nbreak",
      skipped: false,
    },
    "skip if true": {
      file: "names.test.ts",
      fullName: "skip if true",
      skipped: true,
    },
  });
});

// Bun writes neither, but a report from elsewhere may: XML names are
// case-sensitive, and a Windows run separates paths with `\`.
test("keeps a reference that is no XML entity as written, and reads paths with `/`", () => {
  const [testCase] = parseJunitTestCases(
    [
      '<testsuite name="src\\chat\\a.test.ts" file="src\\chat\\a.test.ts">',
      '<testcase name="&AMP; &Lt; &nbsp; &#X41;&#x42;&#67; &#99999999; &amp;" file="src\\chat\\a.test.ts" />',
      "</testsuite>",
    ].join(""),
  );

  expect(testCase).toEqual({
    file: "src/chat/a.test.ts",
    fullName: "&AMP; &Lt; &nbsp; ABC &#99999999; &",
    name: "&AMP; &Lt; &nbsp; ABC &#99999999; &",
    scopes: [],
    line: undefined,
    ms: undefined,
    skipped: false,
    failure: undefined,
  });
});

test("an error beside a time limit counts as an error, whichever comes first", () => {
  const limit = '<failure type="TimeoutError" message="test timed out" />';
  const error = '<failure type="AssertionError" message="expected 1" />';
  const failureOf = (...failures: readonly string[]) =>
    parseJunitTestCases(
      `<testsuite name="a.test.ts"><testcase name="t">${failures.join("")}</testcase></testsuite>`,
    ).map(({ failure }) => failure);

  expect(failureOf(limit)).toEqual(["timeout"]);
  expect(failureOf(limit, error)).toEqual(["error"]);
  expect(failureOf(error, limit)).toEqual(["error"]);
});

test("an isolated run reports every file in one report, and a file without tests not at all", async () => {
  const cases = parseJunitTestCases(
    await runBunTest([
      "--isolate",
      "./names.test.ts",
      "./second.test.ts",
      "./empty.test.ts",
    ]),
  );

  expect([...new Set(cases.map(({ file }) => file))].toSorted()).toEqual([
    "names.test.ts",
    "second.test.ts",
  ]);
  expect(byName(cases)["second file second test"]).toEqual({
    file: "second.test.ts",
    fullName: "second file second test",
    skipped: false,
  });
});
