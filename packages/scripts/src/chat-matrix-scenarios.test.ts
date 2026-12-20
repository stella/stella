import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  activeMatrixScenarios,
  matrixScenariosToCheck,
  missingMatrixScenarios,
  missingMutationOutcomes,
  type MutationEntry,
  type MutationScenario,
  narrowsTestSelection,
  readMutationMatrix,
  scenarioTestPattern,
  verifyMatrixScenarios,
} from "./chat-matrix-scenarios";
import { parseJunitTestCases } from "./junit-test-cases";

const SCENARIO_FILE = "src/chat/scenario.test.ts";

const FIXTURE = `import { describe, expect, test } from "bun:test";

describe("live parity", () => {
  describe("approvals", () => {
    test("keeps (a) call", () => {
      expect(1).toBe(1);
    });
  });
  test("keeps (a) call twice", () => {
    expect(1).toBe(1);
  });
  test.skip("waits for the user", () => {
    expect(1).toBe(1);
  });
});

test("top-level <scenario> & co", () => {
  expect(1).toBe(1);
});
`;

let directory = "";

/** A real `bun test` run of the fixture, its report and its parsed cases. */
const runFixture = async (args: readonly string[] = []) => {
  const junitPath = path.join(directory, `${String(Bun.nanoseconds())}.xml`);
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      `./${SCENARIO_FILE}`,
      ...args,
      "--reporter=junit",
      `--reporter-outfile=${junitPath}`,
    ],
    { cwd: directory, stdout: "ignore", stderr: "ignore" },
  );
  expect(await child.exited).toBe(0);
  return {
    junitPath,
    testCases: parseJunitTestCases(readFileSync(junitPath, "utf-8")),
  };
};

beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "chat-matrix-scenarios-"));
  const file = path.join(directory, SCENARIO_FILE);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, FIXTURE);
});

afterAll(() => {
  rmSync(directory, { force: true, recursive: true });
});

const scenario = (id: string, testName: string): MutationScenario => ({
  file: SCENARIO_FILE,
  id,
  test: testName,
});

describe("missingMatrixScenarios", () => {
  test("accepts a test inside describe blocks or at the top level, by its own name", async () => {
    const { testCases } = await runFixture();

    expect(
      missingMatrixScenarios({
        ranFiles: new Set([SCENARIO_FILE]),
        scenarios: [
          scenario("nested", "keeps (a) call"),
          scenario("one-describe", "keeps (a) call twice"),
          scenario("top", "top-level <scenario> & co"),
        ],
        testCases,
      }),
    ).toEqual([]);
  });

  test("reports a renamed test as absent and a skipped one as skipped", async () => {
    const { testCases } = await runFixture();

    expect(
      missingMatrixScenarios({
        ranFiles: new Set([SCENARIO_FILE]),
        scenarios: [
          scenario("renamed", "keeps a call"),
          scenario("mid-word", "eps (a) call"),
          scenario("skipped", "waits for the user"),
        ],
        testCases,
      }),
    ).toEqual([
      { ...scenario("renamed", "keeps a call"), why: "absent" },
      { ...scenario("mid-word", "eps (a) call"), why: "absent" },
      { ...scenario("skipped", "waits for the user"), why: "skipped" },
    ]);
  });

  test("a file the run did not include is not checked; one it ran but that has no tests is", () => {
    const missing = missingMatrixScenarios({
      ranFiles: new Set(["src/chat/emptied.test.ts"]),
      scenarios: [
        scenario("elsewhere", "keeps (a) call"),
        { file: "src/chat/emptied.test.ts", id: "emptied", test: "anything" },
      ],
      testCases: [],
    });

    expect(missing.map(({ id, why }) => ({ id, why }))).toEqual([
      { id: "emptied", why: "absent" },
    ]);
  });

  // A report written on Windows separates its paths with `\`.
  test("matches files whatever their path separator", () => {
    const windowsFile = SCENARIO_FILE.replaceAll("/", "\\");
    const found = (ranFile: string, reportedFile: string) =>
      missingMatrixScenarios({
        ranFiles: new Set([ranFile]),
        scenarios: [scenario("nested", "keeps (a) call")],
        testCases: [
          {
            file: reportedFile,
            fullName: "outer keeps (a) call",
            skipped: false,
          },
        ],
      });

    expect(found(windowsFile, windowsFile)).toEqual([]);
    expect(found(SCENARIO_FILE, windowsFile)).toEqual([]);
    expect(found(windowsFile, SCENARIO_FILE)).toEqual([]);
    expect(found(windowsFile, "src/chat/other.test.ts")).toEqual([
      { ...scenario("nested", "keeps (a) call"), why: "absent" },
    ]);
  });

  test("accepts exactly the tests `bun test -t` runs with the matrix runner's own pattern", async () => {
    const { testCases } = await runFixture();
    for (const name of ["keeps (a) call", "top-level <scenario> & co"]) {
      const filtered = await runFixture(["-t", scenarioTestPattern(name)]);
      const ranByBun = filtered.testCases
        .filter(({ skipped }) => !skipped)
        .map(({ fullName }) => fullName);
      const pattern = new RegExp(scenarioTestPattern(name), "u");
      expect(ranByBun.length).toBeGreaterThan(0);
      expect(
        testCases
          .filter(({ fullName, skipped }) => !skipped && pattern.test(fullName))
          .map(({ fullName }) => fullName),
      ).toEqual(ranByBun);
    }
  });
});

describe("verifyMatrixScenarios", () => {
  test("names the entry, its file, its test and what to do", async () => {
    const { junitPath } = await runFixture();

    const message = verifyMatrixScenarios({
      junitPath,
      ranFiles: new Set([SCENARIO_FILE]),
      scenarios: [
        scenario("kept", "keeps (a) call"),
        scenario("renamed-entry", "keeps the call"),
      ],
    });

    expect(message).toBe(
      [
        "1 active mutation matrix entry names a scenario test that did not run:",
        `  renamed-entry: ${SCENARIO_FILE}: "keeps the call" matches no test`,
        "Point the entry's scenario.test at the test that now covers its behaviour, or retire it with a reason if its target was removed.",
      ].join("\n"),
    );
  });

  test("passes when every scenario ran, and needs no report when no scenario file ran", async () => {
    const { junitPath } = await runFixture();

    expect(
      verifyMatrixScenarios({
        junitPath,
        ranFiles: new Set([SCENARIO_FILE]),
        scenarios: [scenario("kept", "keeps (a) call")],
      }),
    ).toBeUndefined();
    expect(
      verifyMatrixScenarios({
        junitPath: path.join(directory, "never-written.xml"),
        ranFiles: new Set(["src/other.test.ts"]),
        scenarios: [scenario("kept", "keeps (a) call")],
      }),
    ).toBeUndefined();
  });

  test("a scenario file that ran without a report fails rather than passes", () => {
    expect(
      verifyMatrixScenarios({
        junitPath: path.join(directory, "never-written.xml"),
        ranFiles: new Set([SCENARIO_FILE]),
        scenarios: [scenario("kept", "keeps (a) call")],
      }),
    ).toContain("wrote no JUnit report");
  });
});

describe("matrixScenariosToCheck", () => {
  const entry = (
    id: string,
    file: string,
    status: MutationEntry["status"],
  ): MutationEntry => ({
    behaviour: "fixture behaviour",
    file: "src/target.ts",
    fix: "fixture",
    id,
    oracle: "fixture.oracle",
    ...(status === "active" ? {} : { reason: "fixture reason" }),
    replace: "b",
    scenario: { file, test: `${id} test` },
    search: "a",
    status,
  });

  test("an active oracle survives refactoring and cannot be traded for a different check", () => {
    const active = entry("preserve", "src/scenario.test.ts", "active");
    const retired = entry("preserve", "src/scenario.test.ts", "retired");
    const check = (entries: MutationEntry[], exists = true) =>
      missingMutationOutcomes([active], entries, () => exists);
    expect(
      check([
        {
          ...active,
          file: "moved.ts",
          scenario: { file: "new.test.ts", test: "renamed" },
        },
      ]),
    ).toEqual([]);
    expect(check([])).toHaveLength(1);
    expect(check([{ ...active, id: "replacement" }])).toHaveLength(1);
    expect(check([{ ...active, oracle: "another.oracle" }])).toHaveLength(1);
    expect(check([{ ...retired, status: "pending" }])).toHaveLength(1);
    const moved = { ...retired, file: "moved.ts" };
    expect(
      missingMutationOutcomes([active], [moved], (file) => file === moved.file),
    ).toHaveLength(1);
    const revised = { ...active, search: "revised" };
    expect(check([revised])).toEqual([]);
    expect(
      check([{ ...revised, scenario: { file: "other.ts", test: "other" } }]),
    ).toHaveLength(1);
    expect(check([retired])).toHaveLength(1);
    expect(check([{ ...retired, reason: " " }], false)).toHaveLength(1);
    expect(check([retired], false)).toEqual([]);
    expect(missingMutationOutcomes([retired], [], () => true)).toEqual([]);
  });

  test("splits active entries between the api and the web runner, web paths relative to apps/web", () => {
    const entries = [
      entry("api-active", "src/a.test.ts", "active"),
      entry("api-retired", "src/b.test.ts", "retired"),
      entry("web-active", "../web/src/c.dom.test.tsx", "active"),
      entry("web-pending", "../web/src/d.test.ts", "pending"),
    ];

    expect(activeMatrixScenarios(entries, "api")).toEqual([
      { file: "src/a.test.ts", id: "api-active", test: "api-active test" },
    ]);
    expect(activeMatrixScenarios(entries, "web")).toEqual([
      { file: "src/c.dom.test.tsx", id: "web-active", test: "web-active test" },
    ]);
  });

  test("checks nothing for a property run or a run that leaves tests out", () => {
    const matrixPath = path.join(directory, "matrix.json");
    writeFileSync(
      matrixPath,
      JSON.stringify({
        entries: [entry("api-active", "src/a.test.ts", "active")],
      }),
    );
    const check = (args: readonly string[], propertyRun = false) =>
      matrixScenariosToCheck({
        args,
        matrixPath,
        propertyRun,
        testPackage: "api",
      }).map(({ id }) => id);

    expect(check(["--bail", "--isolate"])).toEqual(["api-active"]);
    expect(check([], true)).toEqual([]);
    for (const filtered of [
      ["-t", "name"],
      ["-t=name"],
      ["--test-name-pattern", "name"],
      ["--test-name-pattern=name"],
      ["--only"],
      ["--shard=1/2"],
      ["--changed"],
      ["--changed=origin/main"],
      ["--path-ignore-patterns", "src/**"],
      ["--path-ignore-patterns=src/**"],
    ]) {
      expect(narrowsTestSelection(filtered)).toBe(true);
      expect(check(filtered)).toEqual([]);
    }
    expect(narrowsTestSelection(["--timeout", "5000", "--todo"])).toBe(false);
  });

  test("the committed matrix reads, and each active entry belongs to one runner", () => {
    const entries = readMutationMatrix();
    const active = entries.filter(({ status }) => status === "active");

    expect(active.length).toBeGreaterThan(0);
    expect(
      activeMatrixScenarios(entries, "api").length +
        activeMatrixScenarios(entries, "web").length,
    ).toBe(active.length);
  });
});
