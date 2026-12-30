import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { bunfigTestPreloads } from "../apps/api/scripts/test-preloads";
import { GIT_LIST_FILES } from "../packages/scripts/src/git-tracked-paths.ts";
import { buildImportGraph } from "./api-test-impact";
import { readCiCheckCommandText } from "./ci-check-pool-registry";
import { comparisonBase } from "./ci-comparison-base";
import depthScriptTests from "./depth-script-tests.json" with { type: "json" };
import {
  API_TEST_ENVIRONMENT_PATH,
  apiEnvironmentTests,
  balanceTestFiles,
  changedDeclarations,
  decodeTraceString,
  discoverScriptTests,
  gitInvocation,
  parseScriptTestArguments,
  planScriptTestRun,
  prepareStrace,
  SCAN_PRELOAD_PATH,
  scanInputDeclaration,
  SCRIPT_TEST_MODES,
  SCRIPT_TEST_TRACE_FILTER,
  SCRIPT_TEST_TRACE_SYSCALLS,
  selectAffectedScriptTests,
  selectScriptTests,
  SHARED_PROCESS_PRELOAD as RUNNER_SHARED_PROCESS_PRELOAD,
  tracedAllowance,
  uncoveredScans,
  undeclaredTracedFiles,
  unlistedTestCommands,
  unlistedTests,
  verificationOrder,
} from "./run-unlisted-script-tests";
import { scriptTestDeclarationError } from "./script-test-declarations";
import scriptTestInputs from "./script-test-inputs.json" with { type: "json" };

describe("apiEnvironmentTests", () => {
  test("isolates every test that reaches the API test environment, however indirectly", () => {
    const root = mkdtempSync(path.join(tmpdir(), "api-environment-tests-"));
    try {
      const write = (file: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), text);
      };
      write(API_TEST_ENVIRONMENT_PATH, "export {};\n");
      write("apps/api/src/runtime-mode.ts", "export const mode = 1;\n");
      write(
        "scripts/helper.ts",
        'export const load = () => import("../apps/api/src/tests/setup-env");\n',
      );
      write(
        "scripts/direct.test.ts",
        'await import("../apps/api/src/tests/setup-env");\n',
      );
      write(
        "scripts/indirect.test.ts",
        'import { load } from "./helper";\nvoid load;\n',
      );
      write(
        "scripts/api-module.test.ts",
        'import { mode } from "../apps/api/src/runtime-mode";\nvoid mode;\n',
      );
      write("scripts/plain.test.ts", "export {};\n");
      write("scripts/plain.sh", "true\n");
      const files = [
        "scripts/direct.test.ts",
        "scripts/indirect.test.ts",
        "scripts/api-module.test.ts",
        "scripts/plain.test.ts",
        "scripts/plain.sh",
      ];
      const graph = buildImportGraph(
        root,
        files.filter((file) => file.endsWith(".ts")),
      );
      // A test that only loads an API module shares a process safely; the
      // tests that seed the environment for the API modules cannot.
      expect([...apiEnvironmentTests(files, graph.closure)].toSorted()).toEqual(
        ["scripts/direct.test.ts", "scripts/indirect.test.ts"],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("balanceTestFiles", () => {
  const weights: Record<string, number> = {
    "scripts/a.test.ts": 9,
    "scripts/b.test.ts": 5,
    "scripts/c.test.ts": 4,
    "scripts/d.test.ts": 3,
    "scripts/e.test.ts": 3,
  };
  const weightOf = (file: string) => weights[file] ?? 0;

  test("places every file exactly once, heaviest first onto the lightest group", () => {
    const groups = balanceTestFiles(Object.keys(weights), 2, weightOf);
    expect(groups).toEqual([
      ["scripts/a.test.ts", "scripts/d.test.ts"],
      ["scripts/b.test.ts", "scripts/c.test.ts", "scripts/e.test.ts"],
    ]);
    expect(groups.flat().toSorted()).toEqual(Object.keys(weights).toSorted());
  });

  test("is independent of input order", () => {
    const files = Object.keys(weights);
    expect(balanceTestFiles(files.toReversed(), 2, weightOf)).toEqual(
      balanceTestFiles(files, 2, weightOf),
    );
  });

  test("never makes empty groups", () => {
    expect(balanceTestFiles(["scripts/a.test.ts"], 3, weightOf)).toEqual([
      ["scripts/a.test.ts"],
    ]);
    expect(balanceTestFiles([], 2, weightOf)).toEqual([]);
  });

  test("splits Bun tests into one command per group with the timeout on each", () => {
    expect(
      unlistedTestCommands({
        files: ["scripts/a.test.ts", "scripts/b.test.ts", "scripts/check.sh"],
        timeout: 35_000,
        shared: false,
        groups: 2,
        weightOf,
      }),
    ).toEqual([
      ["bun", "test", "--timeout", "35000", "./scripts/a.test.ts"],
      ["bun", "test", "--timeout", "35000", "./scripts/b.test.ts"],
      ["bash", "scripts/check.sh"],
    ]);
  });
});

describe("unlistedTests", () => {
  test("nested parallel commands remain listed without losing the remainder", () => {
    expect(
      unlistedTests(
        ["scripts/nested.test.ts", "scripts/unlisted.test.ts"],
        "jobs:\n  checks:\n    steps:\n      - parallel:\n          - parallel:\n              - name: Nested check\n                run: bun test scripts/nested.test.ts\n",
      ),
    ).toEqual(["scripts/unlisted.test.ts"]);
  });

  test("keeps only the tests no workflow names", () => {
    const workflowText = [
      "run: bun test scripts/listed.test.ts",
      "run: bash scripts/listed-shell.test.sh",
    ].join("\n");

    expect(
      unlistedTests(
        [
          "scripts/orphan.test.ts",
          "scripts/listed.test.ts",
          "scripts/listed-shell.test.sh",
          "scripts/orphan-shell.test.sh",
        ],
        workflowText,
      ),
    ).toEqual(["scripts/orphan-shell.test.sh", "scripts/orphan.test.ts"]);
  });

  test("does not count a test as listed because a longer name contains it", () => {
    expect(
      unlistedTests(
        ["scripts/plan.test.ts"],
        "run: bun test scripts/ci-plan.test.ts",
      ),
    ).toEqual(["scripts/plan.test.ts"]);
  });

  test("does not count a test named only in a comment as listed", () => {
    expect(
      unlistedTests(
        ["scripts/commented.test.ts"],
        "      # see scripts/commented.test.ts\n      run: bun test other",
      ),
    ).toEqual(["scripts/commented.test.ts"]);
  });
});

describe("selectScriptTests", () => {
  test("partitions depth tests away from the default runner", () => {
    const discovered = ["scripts/fast.test.ts", "scripts/depth.test.ts"];
    const depth = ["scripts/depth.test.ts"];
    expect(selectScriptTests(discovered, depth, false)).toEqual([
      "scripts/fast.test.ts",
    ]);
    expect(selectScriptTests(discovered, depth, true)).toEqual([
      "scripts/depth.test.ts",
    ]);
  });
});

describe("parseScriptTestArguments", () => {
  test("accepts the default and a positive integer timeout", () => {
    expect(parseScriptTestArguments([])).toEqual({
      type: "valid",
      timeout: undefined,
      depth: false,
      mode: SCRIPT_TEST_MODES.affected,
    });
    expect(parseScriptTestArguments(["--timeout", "35000"])).toEqual({
      type: "valid",
      timeout: 35_000,
      depth: false,
      mode: SCRIPT_TEST_MODES.affected,
    });
  });

  test("accepts depth mode in either position", () => {
    expect(
      parseScriptTestArguments(["--depth", "--timeout", "120000"]),
    ).toEqual({
      type: "valid",
      timeout: 120_000,
      depth: true,
      mode: SCRIPT_TEST_MODES.affected,
    });
    expect(
      parseScriptTestArguments(["--timeout", "120000", "--depth"]),
    ).toEqual({
      type: "valid",
      timeout: 120_000,
      depth: true,
      mode: SCRIPT_TEST_MODES.affected,
    });
  });

  test("accepts a standalone declaration census", () => {
    expect(parseScriptTestArguments(["--check-declarations"])).toEqual({
      type: "valid",
      mode: SCRIPT_TEST_MODES.checkDeclarations,
    });
  });

  test("declaration verification takes a budget for each kind of test", () => {
    expect(
      parseScriptTestArguments([
        "--verify-declarations",
        "--timeout",
        "35000",
        "--depth-timeout",
        "120000",
      ]),
    ).toEqual({
      type: "valid",
      timeout: 35_000,
      depthTimeout: 120_000,
      mode: SCRIPT_TEST_MODES.verifyDeclarations,
    });
  });

  test.each([
    [["--depth", "--depth"], "--depth may be supplied once"],
    [
      ["--verify-declarations", "--verify-declarations"],
      "--verify-declarations may be supplied once",
    ],
    [["--depth", "--verify-declarations"], "already runs the depth tests"],
    [["--depth-timeout", "1"], "requires --verify-declarations"],
    [["--verify-declarations", "--depth-timeout", "0"], "positive integer"],
    [["--check-declarations", "--depth"], "unknown argument"],
    [["--unknown"], "unknown argument"],
    [["--timeout"], "requires a positive integer"],
    [["--timeout", "0"], "requires a positive integer"],
    [["--timeout", "-1"], "requires a positive integer"],
    [["--timeout", "1.5"], "requires a positive integer"],
    [["--timeout", "9007199254740992"], "requires a positive integer"],
    [["--timeout", "1", "--timeout", "2"], "may be supplied once"],
  ] as const)("rejects %j", (args, message) => {
    expect(parseScriptTestArguments(args)).toEqual({
      type: "invalid",
      message: expect.stringContaining(message),
    });
  });
});

describe("unlistedTestCommands", () => {
  test("forwards the timeout to all Bun tests and preserves shell invocations", () => {
    expect(
      unlistedTestCommands({
        files: [
          "scripts/first.test.ts",
          "scripts/second.test.ts",
          "scripts/check.sh",
        ],
        timeout: 35_000,
        shared: false,
      }),
    ).toEqual([
      [
        "bun",
        "test",
        "--timeout",
        "35000",
        "./scripts/first.test.ts",
        "./scripts/second.test.ts",
      ],
      ["bash", "scripts/check.sh"],
    ]);
  });

  test("preserves the default Bun invocation when timeout is absent", () => {
    expect(
      unlistedTestCommands({
        files: ["scripts/first.test.ts", "scripts/check.sh"],
        timeout: undefined,
        shared: false,
      }),
    ).toEqual([
      ["bun", "test", "./scripts/first.test.ts"],
      ["bash", "scripts/check.sh"],
    ]);
  });
});

const repositoryRoot = path.resolve(import.meta.dir, "..");
/** The runner's shared-process preload, named here by its literal path. */
const SHARED_PROCESS_PRELOAD = path.join(
  repositoryRoot,
  "scripts/shared-script-test-preload.ts",
);

describe("shared script test processes", () => {
  test("the preload named here is the runner's", () => {
    expect(SHARED_PROCESS_PRELOAD).toBe(RUNNER_SHARED_PROCESS_PRELOAD);
  });

  test("preload the shared-process guard before any test file", () => {
    expect(
      unlistedTestCommands({
        files: ["scripts/a.test.ts", "scripts/b.test.ts", "scripts/check.sh"],
        timeout: 35_000,
        shared: true,
      }),
    ).toEqual([
      [
        "bun",
        "test",
        "--preload",
        SHARED_PROCESS_PRELOAD,
        "--timeout",
        "35000",
        "./scripts/a.test.ts",
        "./scripts/b.test.ts",
      ],
      ["bash", "scripts/check.sh"],
    ]);
  });

  test("refuse the API test environment loaded through a computed path", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "shared-process-"));
    try {
      // A computed path: the import graph cannot see this load, so the
      // runner would have placed the test in a shared process.
      const environment = path.join(
        repositoryRoot,
        ["apps", "api", "src", "tests", "setup-env.ts"].join("/"),
      );
      const testFile = path.join(directory, "computed.test.ts");
      writeFileSync(
        testFile,
        `import { test } from "bun:test";\nconst target = ${JSON.stringify(environment)};\nawait import(target);\ntest("loaded", () => {});\n`,
      );
      const result = Bun.spawnSync(
        [
          process.execPath,
          "test",
          "--preload",
          SHARED_PROCESS_PRELOAD,
          testFile,
        ],
        { cwd: directory, stdout: "pipe", stderr: "pipe" },
      );
      expect(result.exitCode).not.toBe(0);
      expect(
        `${result.stdout.toString()}${result.stderr.toString()}`,
      ).toContain("was loaded in a Bun process shared by several script tests");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("script test impact selection", () => {
  const makeFixture = () => {
    const root = mkdtempSync(path.join(tmpdir(), "script-test-impact-"));
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    writeFileSync(
      path.join(root, "scripts/run-unlisted-script-tests.ts"),
      "export const runner = true;\n",
    );
    writeFileSync(
      path.join(root, "scripts/subject.ts"),
      'import { value } from "./transitive"; export { value };\n',
    );
    writeFileSync(
      path.join(root, "scripts/transitive.ts"),
      "export const value = 1;\n",
    );
    writeFileSync(
      path.join(root, "scripts/subject.test.ts"),
      'import { value } from "./subject"; void value;\n',
    );
    writeFileSync(
      path.join(root, "scripts/reader.test.ts"),
      'import { readFileSync } from "node:fs"; readFileSync("data/value.txt");\n',
    );
    return root;
  };

  const subjectExemption = {
    "scripts/subject.test.ts": "Only reads its import closure",
  };

  test("selects changed subjects, transitive imports, declared data, and new tests", () => {
    const root = makeFixture();
    const tests = ["scripts/subject.test.ts", "scripts/reader.test.ts"];
    const inputs = { "scripts/reader.test.ts": ["data/**"] };
    try {
      expect(
        selectAffectedScriptTests({
          tests,
          changed: ["scripts/subject.ts"],
          root,
          inputs,
          exemptions: subjectExemption,
        }).files,
      ).toEqual(["scripts/subject.test.ts"]);
      expect(
        selectAffectedScriptTests({
          tests,
          changed: ["scripts/transitive.ts"],
          root,
          inputs,
          exemptions: subjectExemption,
        }).files,
      ).toEqual(["scripts/subject.test.ts"]);
      expect(
        selectAffectedScriptTests({
          tests,
          changed: ["data/value.txt"],
          root,
          inputs,
          exemptions: subjectExemption,
        }).files,
      ).toEqual(["scripts/reader.test.ts"]);
      expect(
        selectAffectedScriptTests({
          tests,
          changed: ["scripts/reader.test.ts"],
          root,
          inputs,
          exemptions: subjectExemption,
        }).files,
      ).toEqual(["scripts/reader.test.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("configuration and runner changes select every test", () => {
    const root = makeFixture();
    const tests = ["scripts/subject.test.ts", "scripts/reader.test.ts"];
    const inputs = { "scripts/reader.test.ts": ["data/**"] };
    try {
      for (const changed of [
        "package.json",
        "bun.lock",
        "tsconfig.build.json",
        "bunfig.toml",
        "scripts/run-unlisted-script-tests.ts",
      ]) {
        expect(
          selectAffectedScriptTests({
            tests,
            changed: [changed],
            root,
            inputs,
            exemptions: subjectExemption,
          }).files,
        ).toEqual(tests);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a scan preload change selects only the tests that import it", () => {
    const root = makeFixture();
    writeFileSync(
      path.join(root, SCAN_PRELOAD_PATH),
      "export const preload = true;\n",
    );
    writeFileSync(
      path.join(root, "scripts/preload.test.ts"),
      'import { preload } from "./script-test-scan-preload"; void preload;\n',
    );
    const tests = [
      "scripts/subject.test.ts",
      "scripts/reader.test.ts",
      "scripts/preload.test.ts",
    ];
    try {
      expect(
        selectAffectedScriptTests({
          tests,
          changed: [SCAN_PRELOAD_PATH],
          root,
          inputs: { "scripts/reader.test.ts": ["data/**"] },
          exemptions: {
            ...subjectExemption,
            "scripts/preload.test.ts": "Only reads its import closure",
          },
        }),
      ).toEqual({ files: ["scripts/preload.test.ts"], skipped: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a declaration edit selects only its own test when the edit is known", () => {
    const root = makeFixture();
    const tests = ["scripts/subject.test.ts", "scripts/reader.test.ts"];
    const inputs = { "scripts/reader.test.ts": ["data/**"] };
    const changed = ["scripts/script-test-inputs.json"];
    writeFileSync(
      path.join(root, "scripts/run-unlisted-script-tests.ts"),
      'import inputs from "./script-test-inputs.json" with { type: "json" };\nexport { inputs };\n',
    );
    writeFileSync(path.join(root, "scripts/script-test-inputs.json"), "{}\n");
    try {
      expect(
        selectAffectedScriptTests({
          tests,
          changed,
          root,
          inputs,
          exemptions: subjectExemption,
          declarationChanges: new Set(["scripts/reader.test.ts"]),
        }),
      ).toEqual({ files: ["scripts/reader.test.ts"], skipped: 1 });
      expect(
        selectAffectedScriptTests({
          tests,
          changed,
          root,
          inputs,
          exemptions: subjectExemption,
          declarationChanges: "all",
        }),
      ).toEqual({
        files: tests,
        skipped: 0,
        reason: "shared test configuration or runner changed",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a change to the shared-process preload or its imports runs every test", () => {
    const root = makeFixture();
    writeFileSync(
      path.join(root, "scripts/shared-script-test-preload.ts"),
      'import { environment } from "./api-test-environment"; void environment;\n',
    );
    writeFileSync(
      path.join(root, "scripts/api-test-environment.ts"),
      "export const environment = 1;\n",
    );
    const tests = ["scripts/subject.test.ts", "scripts/reader.test.ts"];
    try {
      for (const changed of [
        "scripts/shared-script-test-preload.ts",
        "scripts/api-test-environment.ts",
      ]) {
        expect(
          selectAffectedScriptTests({
            tests,
            changed: [changed],
            root,
            inputs: { "scripts/reader.test.ts": ["data/**"] },
            exemptions: subjectExemption,
          }),
        ).toEqual({
          files: tests,
          skipped: 0,
          reason: "shared test configuration or runner changed",
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("undeclared tests run even when their files and inputs are unchanged", () => {
    const root = makeFixture();
    try {
      const shellTest = "scripts/new.test.sh";
      writeFileSync(path.join(root, shellTest), "#!/usr/bin/env bash\n");
      const tests = discoverScriptTests(root).toSorted();
      const inputs = { "scripts/subject.test.ts": ["scripts/subject.ts"] };
      for (const changed of [[], ["docs/unrelated.md"]]) {
        expect(
          selectAffectedScriptTests({ tests, root, inputs, changed }),
        ).toEqual({
          files: [shellTest, "scripts/reader.test.ts"],
          skipped: 1,
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the declaration census reports the JSON entries for missing tests", () => {
    const root = makeFixture();
    try {
      const shellTest = "scripts/new.test.sh";
      writeFileSync(path.join(root, shellTest), "#!/usr/bin/env bash\n");
      const tests = discoverScriptTests(root);
      const declarations = {
        inputs: {},
        noTrackedInputs: subjectExemption,
      };
      expect(scriptTestDeclarationError(tests, declarations)).toBe(
        [
          'Script tests with undeclared inputs. Add these entries to "inputs" in scripts/script-test-inputs.json:',
          '  "scripts/new.test.sh": ["**"],',
          '  "scripts/reader.test.ts": ["**"],',
        ].join("\n"),
      );
      expect(
        scriptTestDeclarationError(tests, {
          inputs: {
            [shellTest]: ["**"],
            "scripts/reader.test.ts": ["data/**"],
          },
          noTrackedInputs: subjectExemption,
        }),
      ).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails the census for an empty reader declaration", () => {
    const root = makeFixture();
    try {
      expect(() =>
        selectAffectedScriptTests({
          tests: ["scripts/reader.test.ts"],
          changed: [],
          root,
          inputs: { "scripts/reader.test.ts": [] },
        }),
      ).toThrow("undeclared data inputs");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a test reaching generated or unresolvable sources must declare **", () => {
    const root = makeFixture();
    writeFileSync(
      path.join(root, "scripts/generated.test.ts"),
      'import { value } from "./generated/output"; void value;\n',
    );
    const tests = ["scripts/subject.test.ts", "scripts/generated.test.ts"];
    const tracked = new Set([
      "scripts/run-unlisted-script-tests.ts",
      "scripts/subject.ts",
      "scripts/transitive.ts",
      "scripts/subject.test.ts",
      "scripts/generated.test.ts",
    ]);
    const inputs = { "scripts/generated.test.ts": ["data/**"] };
    try {
      expect(() =>
        selectAffectedScriptTests({
          tests,
          changed: [],
          root,
          inputs,
          exemptions: subjectExemption,
          tracked,
        }),
      ).toThrow("unresolved or generated imports");
      mkdirSync(path.join(root, "scripts/generated"));
      writeFileSync(
        path.join(root, "scripts/generated/output.ts"),
        "export const value = 1;\n",
      );
      expect(() =>
        selectAffectedScriptTests({
          tests,
          changed: [],
          root,
          inputs,
          exemptions: subjectExemption,
          tracked,
        }),
      ).toThrow("unresolved or generated imports");
      expect(
        selectAffectedScriptTests({
          tests,
          changed: ["docs/unrelated.md"],
          root,
          inputs: { "scripts/generated.test.ts": ["**"] },
          exemptions: subjectExemption,
          tracked,
        }).files,
      ).toEqual(["scripts/generated.test.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("trace paths decode strace escapes before they are matched", () => {
  expect(decodeTraceString("data/tab\\there.txt")).toBe("data/tab\there.txt");
  expect(decodeTraceString("data/line\\nbreak")).toBe("data/line\nbreak");
  expect(decodeTraceString('data/quote\\"d\\\\x')).toBe('data/quote"d\\x');
  expect(decodeTraceString("data/caf\\303\\251.txt")).toBe("data/café.txt");
  expect(decodeTraceString("data/plain-ü.txt")).toBe("data/plain-ü.txt");
  expect(
    undeclaredTracedFiles({
      trace: `1 openat(AT_FDCWD</repo>, "${path.resolve("data/tab\\there.txt")}", O_RDONLY) = 3`,
      closure: new Set(),
      declared: [],
      tracked: new Set(["data/tab\there.txt"]),
    }),
  ).toEqual(["data/tab\there.txt"]);
});

test("tracing names tracked reads outside the closure and declarations", () => {
  expect(
    undeclaredTracedFiles({
      trace: `1 openat(AT_FDCWD, "${path.resolve("apps/api/Dockerfile")}", O_RDONLY) = 3\n1 openat(AT_FDCWD, "${path.resolve("scripts/subject.test.ts")}", O_RDONLY) = 3`,
      closure: new Set(["scripts/subject.test.ts"]),
      declared: [],
      tracked: new Set(["apps/api/Dockerfile", "scripts/subject.test.ts"]),
    }),
  ).toEqual(["apps/api/Dockerfile"]);
});

test("a tracked existence probe requires a file declaration without an open", () => {
  const file = "scripts/script-test-inputs.json";
  expect(existsSync(path.resolve(file))).toBe(true);
  const trace = `1 newfstatat(AT_FDCWD, "${path.resolve(file)}", {st_mode=S_IFREG|0644}, 0) = 0`;
  const options = {
    trace,
    closure: new Set<string>(),
    tracked: new Set([file]),
  };
  expect(undeclaredTracedFiles({ ...options, declared: [] })).toEqual([file]);
  expect(undeclaredTracedFiles({ ...options, declared: [file] })).toEqual([]);
});

test("socket descriptor annotations preserve subsequent path probes", () => {
  const file = "scripts/script-test-inputs.json";
  for (const descriptor of [
    "1<UNIX-STREAM:[31339->31338]>",
    "1<TCP:[127.0.0.1:80->127.0.0.1:90]>",
  ]) {
    expect(
      undeclaredTracedFiles({
        trace: `1 fstat(${descriptor}, {st_mode=S_IFSOCK|0777, st_size=0, ...}) = 0\n1 access("${path.resolve(file)}", F_OK) = 0`,
        closure: new Set(),
        declared: [],
        tracked: new Set([file]),
      }),
    ).toEqual([file]);
  }
});

test("the trace filter is exactly the syscall dependency registry", () => {
  expect(SCRIPT_TEST_TRACE_FILTER).toBe(
    `trace=${Object.keys(SCRIPT_TEST_TRACE_SYSCALLS).join(",")}`,
  );
});

test("every registered file probe verifies its path or descriptor argument", () => {
  const file = "scripts/script-test-inputs.json";
  for (const [name, syscall] of Object.entries(SCRIPT_TEST_TRACE_SYSCALLS)) {
    if (syscall.type === "process" || syscall.type === "directory") {
      continue;
    }
    const argument =
      syscall.type === "descriptor"
        ? `3<${path.resolve(file)}>`
        : JSON.stringify(path.resolve(file));
    const args = Array.from({ length: syscall.argument + 1 }, (_, index) =>
      index === syscall.argument ? argument : "AT_FDCWD",
    );
    const trace = `1 ${name}(${args.join(", ")}) = 0`;
    expect(
      undeclaredTracedFiles({
        trace,
        closure: new Set(),
        tracked: new Set([file]),
        declared: [],
      }),
      name,
    ).toEqual([file]);
  }
});

test("the Dockerfile reader's trace is covered by its declaration", () => {
  const dockerfile = "apps/api/Dockerfile";
  expect(
    undeclaredTracedFiles({
      trace: `1 openat(AT_FDCWD, "${path.resolve(dockerfile)}", O_RDONLY) = 3`,
      closure: new Set(["scripts/api-dockerfile-entrypoints.test.ts"]),
      declared:
        scriptTestInputs.inputs["scripts/api-dockerfile-entrypoints.test.ts"],
      tracked: new Set([dockerfile]),
    }),
  ).toEqual([]);
});

describe("directory scan coverage", () => {
  const withTrackedFixture = (
    run: (fixture: { root: string; tracked: Set<string> }) => void,
  ) => {
    const root = mkdtempSync(path.join(tmpdir(), "script-scans-"));
    mkdirSync(path.join(root, "data"));
    writeFileSync(path.join(root, "data/a.txt"), "a");
    writeFileSync(path.join(root, "data/b.txt"), "b");
    try {
      run({ root, tracked: new Set(["data/a.txt", "data/b.txt"]) });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("file probes use the same changed working directory as scans", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        '1 execve("/bin/sh", ["sh"], 0x0) = 0',
        '1 chdir("data") = 0',
        '1 access("a.txt", F_OK) = 0',
      ].join("\n");
      const options = { trace, closure: new Set<string>(), tracked, root };
      expect(undeclaredTracedFiles({ ...options, declared: [] })).toEqual([
        "data/a.txt",
      ]);
      expect(
        undeclaredTracedFiles({ ...options, declared: ["data/a.txt"] }),
      ).toEqual([]);
    });
  });

  test("an absent repository path requires coverage before a later addition selects the test", () => {
    withTrackedFixture(({ root, tracked }) => {
      const optional = "data/optional.json";
      expect(existsSync(path.join(root, optional))).toBe(false);
      const trace = [
        '1 execve("/bin/sh", ["sh"], 0x0) = 0',
        '1 access("data/optional.json", F_OK) = -1 ENOENT (No such file or directory)',
      ].join("\n");
      const options = { trace, root, tracked, closure: new Set<string>() };
      expect(
        undeclaredTracedFiles({
          ...options,
          declared: ["data/a.txt"],
        }),
      ).toEqual([optional]);
      expect(
        undeclaredTracedFiles({
          ...options,
          declared: ["data/**"],
        }),
      ).toEqual([]);

      mkdirSync(path.join(root, "scripts"));
      const testFile = "scripts/optional.test.ts";
      writeFileSync(
        path.join(root, testFile),
        'import { existsSync } from "node:fs"; existsSync(new URL("../data/optional.json", import.meta.url));\n',
      );
      writeFileSync(path.join(root, optional), "{}\n");
      expect(
        selectAffectedScriptTests({
          tests: [testFile],
          changed: [optional],
          root,
          inputs: { [testFile]: ["data/**"] },
          tracked: new Set([...tracked, testFile, optional]),
        }).files,
      ).toEqual([testFile]);
    });
  });

  type ForkSyscall = {
    [
      Key in keyof typeof SCRIPT_TEST_TRACE_SYSCALLS
    ]: (typeof SCRIPT_TEST_TRACE_SYSCALLS)[Key] extends {
      type: "process";
      operation: "fork";
    }
      ? Key
      : never;
  }[keyof typeof SCRIPT_TEST_TRACE_SYSCALLS];
  const forkCalls = {
    fork: "fork()",
    vfork: "vfork()",
    clone: "clone(child_stack=NULL, flags=SIGCHLD)",
    clone3: "clone3({flags=0}, 88)",
  } as const satisfies Record<ForkSyscall, string>;

  for (const [name, forkCall] of Object.entries(forkCalls)) {
    test(`${name} inherits cwd without applying its later changes to the parent`, () => {
      withTrackedFixture(({ root, tracked }) => {
        const trace = [
          '1 execve("/bin/sh", ["sh"], 0x0) = 0',
          '1 chdir("data") = 0',
          `1 ${forkCall} = 2`,
          '2 chdir("..") = 0',
          '1 access("a.txt", F_OK) = 0',
          '2 access("data/a.txt", F_OK) = 0',
        ].join("\n");
        expect(
          undeclaredTracedFiles({
            trace,
            root,
            tracked,
            closure: new Set(),
            declared: [],
          }),
        ).toEqual(["data/a.txt"]);
      });
    });
  }

  test("CLONE_FS threads share the cwd used by probes and command scans", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        '1 execve("/bin/sh", ["sh"], 0x0) = 0',
        "1 clone(child_stack=NULL, flags=CLONE_FS|CLONE_VM) = 2",
        '2 chdir("data") = 0',
        '1 access("a.txt", F_OK) = 0',
        '1 execve("/usr/bin/ls", ["ls", "."], 0x0) = 0',
      ].join("\n");
      expect(
        undeclaredTracedFiles({
          trace,
          root,
          tracked,
          closure: new Set(),
          declared: [],
        }),
      ).toEqual(["data/a.txt"]);
      expect(
        uncoveredScans({
          trace,
          root,
          tracked,
          scanLog: "",
          declared: ["data/**"],
        }),
      ).toEqual([]);
    });
  });

  test("descriptor directory changes update both probes and command scans", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        '1 execve("/bin/sh", ["sh"], 0x0) = 0',
        `1 fchdir(5<${root}/data>) = 0`,
        '1 access("a.txt", F_OK) = 0',
        '1 execve("/usr/bin/ls", ["ls", "."], 0x0) = 0',
      ].join("\n");
      expect(
        undeclaredTracedFiles({
          trace,
          root,
          tracked,
          closure: new Set(),
          declared: [],
        }),
      ).toEqual(["data/a.txt"]);
      expect(
        uncoveredScans({
          trace,
          root,
          tracked,
          scanLog: "",
          declared: ["data/**"],
        }),
      ).toEqual([]);
    });
  });

  test("an unknown process cwd rejects a relative probe even with complete declarations", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        '1 execve("/bin/sh", ["sh"], 0x0) = 0',
        '2 access("data/a.txt", F_OK) = 0',
      ].join("\n");
      expect(() =>
        undeclaredTracedFiles({
          trace,
          root,
          tracked,
          closure: new Set(),
          declared: ["**"],
        }),
      ).toThrow("cannot resolve the working directory of a file probe");
    });
  });

  test("later annotations resolve an earlier relative probe against its original cwd", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        '1 execve("/bin/sh", ["sh"], 0x0) = 0',
        '2 chdir("data") = 0',
        '2 access("a.txt", F_OK) = 0',
        `2 openat(AT_FDCWD<${root}/data>, ".", O_RDONLY) = 3`,
      ].join("\n");
      expect(
        undeclaredTracedFiles({
          trace,
          root,
          tracked,
          closure: new Set(),
          declared: [],
        }),
      ).toEqual(["data/a.txt"]);
    });
  });

  test("scan log records require an absolute directory", () => {
    withTrackedFixture(({ root, tracked }) => {
      expect(() =>
        uncoveredScans({
          scanLog: JSON.stringify({ directory: "data" }),
          root,
          tracked,
          declared: ["**"],
        }),
      ).toThrow("cannot resolve the working directory of a scan log record");
    });
  });

  test("a directory scan requires one structural recursive declaration", () => {
    withTrackedFixture(({ root, tracked }) => {
      const scanLog = `${JSON.stringify({ directory: path.join(root, "data") })}\n`;
      for (const declared of [
        "data/*",
        "data/*.txt",
        "data/**/_*",
        "data/**/*.json",
      ]) {
        expect(
          uncoveredScans({ scanLog, declared: [declared], tracked, root }),
        ).toEqual([{ directory: path.join(root, "data") }]);
      }
      for (const declared of ["data/**", "**"]) {
        expect(
          uncoveredScans({ scanLog, declared: [declared], tracked, root }),
        ).toEqual([]);
      }
    });
  });

  test("empty directories use the same structural coverage rule", () => {
    withTrackedFixture(({ root }) => {
      mkdirSync(path.join(root, "empty"));
      const scanLog = `${JSON.stringify({ directory: path.join(root, "empty") })}\n`;
      expect(
        uncoveredScans({
          scanLog,
          declared: ["empty/*.txt"],
          tracked: new Set(),
          root,
        }),
      ).toEqual([{ directory: path.join(root, "empty") }]);
      expect(
        uncoveredScans({
          scanLog,
          declared: ["empty/**"],
          tracked: new Set(),
          root,
        }),
      ).toEqual([]);
    });
  });

  test("an ancestor recursive declaration covers a nested scan", () => {
    withTrackedFixture(({ root, tracked }) => {
      const scanLog = `${JSON.stringify({ directory: path.join(root, "parent/data") })}\n`;
      expect(
        uncoveredScans({ scanLog, declared: ["parent/**"], tracked, root }),
      ).toEqual([]);
    });
  });

  test("recognizes a subprocess Git inventory scan", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        `1 openat(AT_FDCWD<${root}>, ".git", O_RDONLY) = 3`,
        '1 execve("/usr/bin/git", ["git", "ls-files", "--", "data"], 0x0) = 0',
      ].join("\n");
      for (const declared of [["data/a.txt"], ["data/*"]]) {
        expect(
          uncoveredScans({ scanLog: "", trace, declared, tracked, root }),
        ).toEqual([{ directory: path.join(root, "data") }]);
      }
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["data/**"],
          tracked,
          root,
        }),
      ).toEqual([]);
    });
  });

  test("git global options move the scan before the subcommand", () => {
    expect(
      gitInvocation([
        "git",
        "--no-pager",
        "-c",
        "core.quotepath=off",
        "-C",
        "parent",
        GIT_LIST_FILES,
        "--",
        "data",
      ]),
    ).toEqual({
      subcommand: GIT_LIST_FILES,
      directory: "parent",
      rest: ["--", "data"],
    });
    expect(
      gitInvocation(["git", "-C", "/repo/sub", GIT_LIST_FILES, "--", "data"])
        .directory,
    ).toBe("/repo/sub");
    expect(
      gitInvocation([
        "git",
        "-C",
        "parent",
        "-C",
        "/repo/sub",
        "-C",
        "child",
        GIT_LIST_FILES,
      ]).directory,
    ).toBe("/repo/sub/child");
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        `1 openat(AT_FDCWD<${root}>, ".git", O_RDONLY) = 3`,
        '1 execve("/usr/bin/git", ["git", "--no-pager", "-C", "parent", "ls-files", "--", "data"], 0x0) = 0',
      ].join("\n");
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["data/**"],
          tracked,
          root,
        }),
      ).toEqual([{ directory: path.join(root, "parent/data") }]);
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["parent/data/**"],
          tracked,
          root,
        }),
      ).toEqual([]);
    });
  });

  test("listings outside the checkout or in installed packages are not scans", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        `1 getdents64(3<${path.dirname(root)}>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(4<${root}/node_modules/.bin>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(5<${root}/packages/x/node_modules>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(6<${root}/.git/refs>, 0x5555 /* 3 entries */, 32768) = 80`,
      ].join("\n");
      expect(
        uncoveredScans({ scanLog: "", trace, declared: [], tracked, root }),
      ).toEqual([]);
    });
  });

  test("a resolver probe into a nested installed package is not an input", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        `1 openat(AT_FDCWD, "${path.join(root, "packages/x/node_modules/dep")}", O_RDONLY) = -1 ENOENT (No such file or directory)`,
        `1 openat(AT_FDCWD, "${path.join(root, "data/missing.txt")}", O_RDONLY) = -1 ENOENT (No such file or directory)`,
      ].join("\n");
      expect(
        undeclaredTracedFiles({
          trace,
          closure: new Set(),
          declared: [],
          tracked,
          root,
        }),
      ).toEqual(["data/missing.txt"]);
    });
  });

  test("a link read of an existing non-link path is not an input", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        `1 readlink("${root}", 0x5555, 1023) = -1 EINVAL (Invalid argument)`,
        `1 readlink("${path.join(root, "packages")}", 0x5555, 1023) = -1 EINVAL (Invalid argument)`,
        `1 readlinkat(AT_FDCWD, "${path.join(root, "packages/x")}", 0x5555, 1023) = -1 EINVAL (Invalid argument)`,
        `1 readlink("${path.join(root, "data/missing.txt")}", 0x5555, 1023) = -1 ENOENT (No such file or directory)`,
      ].join("\n");
      expect(
        undeclaredTracedFiles({
          trace,
          closure: new Set(),
          declared: [],
          tracked,
          root,
        }),
      ).toEqual(["data/missing.txt"]);
    });
  });

  test("a declared module stands for its import closure", () => {
    withTrackedFixture(({ root, tracked }) => {
      mkdirSync(path.join(root, "scripts"));
      mkdirSync(path.join(root, "plugins"));
      mkdirSync(path.join(root, "lib/src"), { recursive: true });
      const testFile = "scripts/subject.test.ts";
      writeFileSync(path.join(root, testFile), "export {};\n");
      writeFileSync(
        path.join(root, "plugins/rule.ts"),
        'import { helper } from "../lib/src/helper"; void helper;\n',
      );
      writeFileSync(
        path.join(root, "lib/src/helper.ts"),
        "export const helper = 1;\n",
      );
      const declared = ["plugins/rule.ts"];
      const graph = buildImportGraph(root, [testFile, ...declared]);
      const closure = tracedAllowance(
        (file) => graph.closure(file),
        testFile,
        declared,
      );
      const allTracked = new Set([
        ...tracked,
        testFile,
        "plugins/rule.ts",
        "lib/src/helper.ts",
      ]);
      // A child process loads the declared module's imports and Bun's
      // resolver lists their directories.
      const trace = [
        `1 openat(AT_FDCWD, "${path.join(root, "lib/src/helper.ts")}", O_RDONLY) = 3`,
        `1 getdents64(3<${root}/lib/src>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(4<${root}/lib>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 openat(AT_FDCWD, "${path.join(root, "data/a.txt")}", O_RDONLY) = 3`,
        `1 getdents64(5<${root}/data>, 0x5555 /* 3 entries */, 32768) = 80`,
      ].join("\n");
      expect(
        undeclaredTracedFiles({
          trace,
          closure,
          declared,
          tracked: allTracked,
          root,
        }),
      ).toEqual(["data/a.txt"]);
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          closure,
          declared,
          tracked: allTracked,
          root,
        }),
      ).toEqual([{ directory: path.join(root, "data"), listing: true }]);
      // A change to the declared module's import selects the test.
      expect(
        selectAffectedScriptTests({
          tests: [testFile],
          changed: ["lib/src/helper.ts"],
          root,
          inputs: { [testFile]: declared },
          tracked: allTracked,
        }).files,
      ).toEqual([testFile]);
    });
  });

  test("a glob's listings down to its static prefix belong to its scan", () => {
    withTrackedFixture(({ root, tracked }) => {
      mkdirSync(path.join(root, "data/nested"));
      const scanLog = `${JSON.stringify({ directory: root, pattern: "data/nested/*.txt" })}\n`;
      const trace = [
        `1 getdents64(3<${root}/data>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(4<${root}/data/nested>, 0x5555 /* 3 entries */, 32768) = 80`,
      ].join("\n");
      expect(
        uncoveredScans({
          scanLog,
          trace,
          declared: ["data/nested/**"],
          tracked,
          root,
        }),
      ).toEqual([]);
      // The glob itself still needs a declaration covering its prefix.
      expect(
        uncoveredScans({ scanLog, trace, declared: [], tracked, root }),
      ).toEqual([{ directory: root, pattern: "data/nested/*.txt" }]);
      // Without the glob, the same listing is a scan of its own.
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["data/nested/**"],
          tracked,
          root,
        }),
      ).toEqual([{ directory: path.join(root, "data"), listing: true }]);
    });
  });

  test("a scan of an import directory requires structural coverage", () => {
    withTrackedFixture(({ root, tracked }) => {
      mkdirSync(path.join(root, "scripts"));
      writeFileSync(
        path.join(root, "scripts/value.ts"),
        "export const value = 1;\n",
      );
      const testFile = "scripts/subject.test.ts";
      writeFileSync(
        path.join(root, testFile),
        'import { readdirSync } from "node:fs"; import { value } from "./value"; readdirSync(import.meta.dir); void value;\n',
      );
      const graph = buildImportGraph(root, [testFile]);
      expect(graph.closure(testFile).has("scripts/value.ts")).toBe(true);
      const trace = `1 getdents64(3<${root}/scripts>, 0x5555 /* 3 entries */, 32768) = 80`;
      const options = {
        scanLog: "",
        trace,
        tracked,
        root,
      };
      expect(
        uncoveredScans({ ...options, declared: ["scripts/value.ts"] }),
      ).toEqual([{ directory: path.join(root, "scripts"), listing: true }]);
      expect(uncoveredScans({ ...options, declared: ["scripts/**"] })).toEqual(
        [],
      );
      expect(
        selectAffectedScriptTests({
          tests: [testFile],
          changed: ["scripts/added.ts"],
          root,
          inputs: { [testFile]: ["scripts/**"] },
          tracked: new Set([...tracked, testFile, "scripts/value.ts"]),
        }).files,
      ).toEqual([testFile]);
    });
  });

  test("scan diagnostics name the exact declaration", () => {
    expect(scanInputDeclaration(path.resolve("scripts"))).toBe("scripts/**");
    expect(
      scanInputDeclaration(path.resolve("packages/property-testing")),
    ).toBe("packages/property-testing/**");
    expect(scanInputDeclaration(path.resolve("."))).toBe("**");
  });

  test("module-resolution getdents64 listings along the static import closure are not flagged", () => {
    withTrackedFixture(({ root, tracked }) => {
      const closure = new Set([
        "scripts/subject.test.ts",
        "packages/portable-path/src/index.ts",
      ]);
      const trace = [
        `1 getdents64(3<${root}>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(4<${root}/scripts>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(5<${root}/packages/portable-path>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(6<${root}/packages/portable-path/src>, 0x5555 /* 3 entries */, 32768) = 80`,
        `1 getdents64(7<${root}/data>, 0x5555 /* 3 entries */, 32768) = 80`,
      ].join("\n");
      // Non-closure directory is still flagged; closure directories are exempt.
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          closure,
          declared: [],
          tracked,
          root,
        }),
      ).toEqual([{ directory: path.join(root, "data"), listing: true }]);
      // Explicit JS-level scans (scanLog) on a closure directory are still caught.
      const scanLog = `${JSON.stringify({ directory: path.join(root, "scripts") })}\n`;
      expect(
        uncoveredScans({
          scanLog,
          trace,
          closure,
          declared: ["data/**"],
          tracked,
          root,
        }),
      ).toEqual([{ directory: path.join(root, "scripts") }]);
    });
  });

  test("glob scan coverage honors the pattern static directory prefix", () => {
    withTrackedFixture(({ root, tracked }) => {
      const scanLog = `${JSON.stringify({
        directory: root,
        pattern: "data/*.txt",
      })}\n`;
      expect(
        uncoveredScans({ scanLog, declared: ["data/**"], tracked, root }),
      ).toEqual([]);
      expect(
        uncoveredScans({ scanLog, declared: ["other/**"], tracked, root }),
      ).toEqual([{ directory: root, pattern: "data/*.txt" }]);
    });
  });

  test("tsconfig extends probes for @stll/typescript-config are exempt", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        `1 openat(AT_FDCWD, "${path.join(root, "@stll/typescript-config/base.json")}", O_RDONLY) = -1 ENOENT (No such file or directory)`,
        `1 openat(AT_FDCWD, "${path.join(root, "packages/sha256/@stll/typescript-config/base.json")}", O_RDONLY) = -1 ENOENT (No such file or directory)`,
      ].join("\n");
      expect(
        undeclaredTracedFiles({
          trace,
          root,
          tracked,
          closure: new Set(),
          declared: [],
        }),
      ).toEqual([]);
    });
  });

  test("a directory listing through any API is a scan", () => {
    withTrackedFixture(({ root, tracked }) => {
      // A named node:fs import bypasses the preload; the listing still
      // reads the directory's entries.
      const trace = `1 getdents64(3<${root}/data>, 0x5555 /* 3 entries */, 32768) = 80`;
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["data/a.txt"],
          tracked,
          root,
        }),
      ).toEqual([{ directory: path.join(root, "data"), listing: true }]);
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["data/**"],
          tracked,
          root,
        }),
      ).toEqual([]);
    });
  });

  test("the runner's own scan preload is never an undeclared input", () => {
    const closures = new Map<string, ReadonlySet<string>>([
      ["scripts/subject.test.ts", new Set(["scripts/subject.test.ts"])],
      [
        SCAN_PRELOAD_PATH,
        new Set([SCAN_PRELOAD_PATH, "scripts/scan-preload-helper.ts"]),
      ],
    ]);
    const trace = [
      `1 openat(AT_FDCWD</repo>, "${path.resolve(SCAN_PRELOAD_PATH)}", O_RDONLY) = 3`,
      `1 openat(AT_FDCWD</repo>, "${path.resolve("scripts/scan-preload-helper.ts")}", O_RDONLY) = 3`,
    ].join("\n");
    expect(
      undeclaredTracedFiles({
        trace,
        closure: tracedAllowance(
          (file) => closures.get(file) ?? new Set(),
          "scripts/subject.test.ts",
        ),
        declared: [],
        tracked: new Set([SCAN_PRELOAD_PATH, "scripts/scan-preload-helper.ts"]),
      }),
    ).toEqual([]);
  });

  test("a truncated trace record fails instead of escaping verification", () => {
    const trace =
      '1 openat(AT_FDCWD</repo>, "apps/web/src/components/a-very-long-"..., O_RDONLY) = 3';
    expect(() =>
      undeclaredTracedFiles({
        trace,
        closure: new Set(),
        declared: [],
        tracked: new Set(),
      }),
    ).toThrow("Truncated trace record");
  });

  test("a relative read resolves against an escaped directory annotation", () => {
    const directory = path
      .resolve("café")
      .replace("é", () => String.raw`\303\251`);
    expect(
      undeclaredTracedFiles({
        trace: `1 openat(AT_FDCWD<${directory}>, "data.txt", O_RDONLY) = 3`,
        closure: new Set(),
        declared: [],
        tracked: new Set(["café/data.txt"]),
      }),
    ).toEqual(["café/data.txt"]);
  });

  test("reads of files whose change selects every test need no declaration", () => {
    const rootPreloads = bunfigTestPreloads(
      readFileSync(path.join(repositoryRoot, "bunfig.toml"), "utf-8"),
    ).map((preload) => path.posix.normalize(preload));
    expect(rootPreloads).not.toEqual([]);
    const shared = [
      "package.json",
      "bunfig.toml",
      ...rootPreloads,
      "tsconfig.scripts.json",
      "packages/sha256/package.json",
      "packages/sha256/tsconfig.json",
    ];
    const trace = [...shared, "scripts/data.json"]
      .map(
        (file) => `1 openat(AT_FDCWD, "${path.resolve(file)}", O_RDONLY) = 3`,
      )
      .join("\n");
    expect(
      undeclaredTracedFiles({
        trace,
        closure: new Set(),
        declared: [],
        tracked: new Set([...shared, "scripts/data.json"]),
      }),
    ).toEqual(["scripts/data.json"]);
  });

  test("an escaped quote before an ellipsis is text, not a cut string", () => {
    for (const script of [
      String.raw`git diff \"origin/$BASE_REF\"...HEAD`,
      String.raw`echo \\\"...`,
    ]) {
      const trace = `1 execve("/usr/bin/bash", ["bash", "-c", "${script}"], 0x0) = 0`;
      expect(() =>
        undeclaredTracedFiles({
          trace,
          closure: new Set(),
          declared: [],
          tracked: new Set(),
        }),
      ).not.toThrow();
    }
    const cut = String.raw`1 execve("/usr/bin/bash", ["bash", "-c", "echo \\"...], 0x0) = 0`;
    expect(() =>
      undeclaredTracedFiles({
        trace: cut,
        closure: new Set(),
        declared: [],
        tracked: new Set(),
      }),
    ).toThrow("Truncated trace record");
  });

  test("resolves subprocess scans against the process working directory", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        `1 openat(AT_FDCWD<${root}>, ".", O_RDONLY) = 3`,
        '1 chdir("sub") = 0',
        '1 execve("/usr/bin/ls", ["ls", "data"], 0x0) = 0',
      ].join("\n");
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["sub/**"],
          tracked,
          root,
        }),
      ).toEqual([]);
    });
  });

  test("a late cwd annotation preserves the directory of the Git invocation", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        '1 execve("/bin/sh", ["sh"], 0x0) = 0',
        '2 execve("/usr/bin/git", ["git", "-C", "parent", "ls-files", "--", "data"], 0x0) = 0',
        '2 chdir("parent") = 0',
        `2 openat(AT_FDCWD<${root}/parent>, ".", O_RDONLY) = 3`,
      ].join("\n");
      const options = { scanLog: "", trace, tracked, root };
      expect(
        uncoveredScans({ ...options, declared: ["parent/data/**"] }),
      ).toEqual([]);
      expect(uncoveredScans({ ...options, declared: [] })).toEqual([
        { directory: path.join(root, "parent/data") },
      ]);
    });
  });

  test("uses a child's annotation before a parent's resumed clone", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        "1 clone(child_stack=NULL <unfinished ...>",
        '2 execve("/usr/bin/ls", ["ls", "data"], 0x0) = 0',
        `2 openat(AT_FDCWD<${root}>, ".", O_RDONLY) = 3`,
        "1 <... clone resumed>) = 2",
      ].join("\n");
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["data/**"],
          tracked,
          root,
        }),
      ).toEqual([]);
    });
  });

  test("ignores a call that never resumed because its thread exited", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        '1 execve("/usr/bin/ls", ["ls", "data"], 0x0) = 0',
        `1 openat(AT_FDCWD<${root}>, ".", O_RDONLY) = 3`,
        "3 futex(0x1, FUTEX_WAIT_PRIVATE, 0, NULL <unfinished ...>",
        "3 +++ exited with 0 +++",
      ].join("\n");
      expect(
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["data/**"],
          tracked,
          root,
        }),
      ).toEqual([]);
    });
  });

  test("fails closed when a traced process has no known working directory", () => {
    withTrackedFixture(({ root, tracked }) => {
      const trace = [
        '1 execve("/bin/sh", ["sh", "-c", "true"], 0x0) = 0',
        '2 execve("/usr/bin/ls", ["ls", "data"], 0x0) = 0',
      ].join("\n");
      expect(() =>
        uncoveredScans({
          scanLog: "",
          trace,
          declared: ["data/*"],
          tracked,
          root,
          testFile: "scripts/example.test.ts",
        }),
      ).toThrow(
        "scripts/example.test.ts: cannot resolve the working directory of a scan by ls",
      );
    });
  });

  test("the preload logs scans and returns the native results unchanged", () => {
    // The preload records real paths (process.cwd() resolves symlinks, such
    // as macOS's /var -> /private/var), so the fixture root is resolved too.
    const root = realpathSync(
      mkdtempSync(path.join(tmpdir(), "scan-preload-")),
    );
    const log = path.join(root, "scans.log");
    mkdirSync(path.join(root, "fixtures/data"), { recursive: true });
    mkdirSync(path.join(root, "fixtures/listed"), { recursive: true });
    mkdirSync(path.join(root, "fixtures/with space"), { recursive: true });
    writeFileSync(path.join(root, "fixtures/data/a.txt"), "a");
    writeFileSync(path.join(root, "fixtures/listed/b.txt"), "b");
    writeFileSync(
      path.join(root, "subject.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'import fs, { readdirSync } from "node:fs";',
        'import { opendir } from "node:fs/promises";',
        'import path from "node:path";',
        'import { pathToFileURL } from "node:url";',
        'test("calls through", async () => {',
        '  process.chdir("fixtures");',
        '  expect(readdirSync("data")).toEqual(["a.txt"]);',
        '  expect([...new Bun.Glob("*.txt").scanSync({ cwd: "data" })]).toEqual(["a.txt"]);',
        // Bun keeps named node:fs imports bound to the original functions,
        // so the preload sees calls through the module object; strace sees
        // the directory opens either way.
        '  expect(fs.globSync("*.txt", { cwd: "listed" })).toEqual(["b.txt"]);',
        '  expect(fs.readdirSync(new URL("with%20space", pathToFileURL(path.join(process.cwd(), "/"))))).toEqual([]);',
        "  const names = [];",
        '  for await (const entry of await opendir("listed")) names.push(entry.name);',
        '  expect(names).toEqual(["b.txt"]);',
        "});",
      ].join("\n"),
    );
    try {
      const result = Bun.spawnSync(
        [
          "bun",
          "test",
          "--preload",
          path.resolve(import.meta.dir, "script-test-scan-preload.ts"),
          "subject.test.ts",
        ],
        {
          cwd: root,
          env: { ...process.env, SCRIPT_TEST_SCAN_LOG: log },
          stderr: "pipe",
        },
      );
      expect(result.stderr.toString()).toContain("1 pass");
      expect(result.exitCode).toBe(0);
      expect(readFileSync(log, "utf-8")).toContain(
        `"directory":"${path.join(root, "fixtures/data")}"`,
      );
      expect(readFileSync(log, "utf-8")).toContain('"pattern":"*.txt"');
      // node:fs glob scans its pattern from `cwd`, not from the pattern.
      expect(readFileSync(log, "utf-8")).toContain(
        `{"directory":"${path.join(root, "fixtures/listed")}","pattern":"*.txt"}`,
      );
      // A file: URL is decoded, so the scan names the real directory.
      expect(readFileSync(log, "utf-8")).toContain(
        `"directory":"${path.join(root, "fixtures/with space")}"`,
      );
      // A promise-API listing leaves a scan record too, so a declaration
      // that covers only today's files cannot pass for it.
      expect(readFileSync(log, "utf-8")).toContain(
        `"directory":"${path.join(root, "fixtures/listed")}"`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("the scan preload wraps every node:fs API that lists a directory", async () => {
  const fs = await import("node:fs");
  const { DIRECTORY_SCAN_APIS, GLOB_SCAN_APIS } =
    await import("./script-test-scan-preload");
  const listing = /^(?:readdir|opendir|glob)(?:Sync)?$/u;
  expect(
    Object.keys(fs.default)
      .filter(
        (name) =>
          listing.test(name) &&
          typeof Reflect.get(fs.default, name) === "function",
      )
      .toSorted(),
  ).toEqual(
    [...DIRECTORY_SCAN_APIS.fs, ...GLOB_SCAN_APIS.fs]
      .filter((name) => typeof Reflect.get(fs.default, name) === "function")
      .toSorted(),
  );
  expect(
    Object.keys(fs.default.promises)
      .filter(
        (name) =>
          listing.test(name) &&
          typeof Reflect.get(fs.default.promises, name) === "function",
      )
      .toSorted(),
  ).toEqual(
    [...DIRECTORY_SCAN_APIS.promises, ...GLOB_SCAN_APIS.promises]
      .filter(
        (name) => typeof Reflect.get(fs.default.promises, name) === "function",
      )
      .toSorted(),
  );
});

test("CI does not require or install strace when no tests are selected", () => {
  let installs = 0;
  expect(
    prepareStrace({
      ci: true,
      selectedTests: 0,
      available: () => false,
      install: () => {
        installs += 1;
      },
    }),
  ).toBe(false);
  expect(installs).toBe(0);
});

describe("declaration verification", () => {
  test("names tests whose declaration or exemption changed", () => {
    expect(
      changedDeclarations(
        {
          inputs: { "a.test.ts": ["data/**"], "b.test.ts": ["x"] },
          noTrackedInputs: { "c.test.ts": "fixtures only" },
        },
        {
          inputs: { "a.test.ts": ["data/**"], "b.test.ts": ["x", "y"] },
          noTrackedInputs: { "d.test.ts": "fixtures only" },
        },
      ),
    ).toEqual(new Set(["b.test.ts", "c.test.ts", "d.test.ts"]));
    expect(changedDeclarations(undefined, { inputs: {} })).toBe("all");
  });

  const tests = ["a.test.ts", "b.test.ts", "c.test.ts"];

  test("a pull request runs its selection untraced, whatever changed", () => {
    for (const comparison of [
      {
        changed: ["a.test.ts", "lib.ts"],
        declarationChanges: new Set<string>(),
      },
      {
        changed: ["scripts/script-test-inputs.json"],
        declarationChanges: new Set(["c.test.ts"]),
      },
      {
        changed: ["scripts/script-test-inputs.json"],
        declarationChanges: "all" as const,
      },
      {
        changed: ["scripts/run-unlisted-script-tests.ts"],
        declarationChanges: new Set<string>(),
      },
      { changed: [SCAN_PRELOAD_PATH], declarationChanges: new Set<string>() },
    ]) {
      const selection = { files: ["a.test.ts", "c.test.ts"], skipped: 1 };
      const selected: unknown[] = [];
      expect(
        planScriptTestRun({
          mode: SCRIPT_TEST_MODES.affected,
          tests,
          comparison,
          selectAffected: (received) => {
            selected.push(received);
            return selection;
          },
        }),
      ).toEqual({ selection, traced: [] });
      expect(selected).toEqual([comparison]);
    }
  });

  test("a missing comparison runs every test untraced", () => {
    expect(
      planScriptTestRun({
        mode: SCRIPT_TEST_MODES.affected,
        tests,
        comparison: undefined,
        selectAffected: () => panic("A selection needs a comparison"),
      }),
    ).toEqual({
      selection: {
        files: tests,
        skipped: 0,
        reason: "no comparison base is available",
      },
      traced: [],
    });
  });

  test("declaration verification runs and traces every test", () => {
    expect(
      planScriptTestRun({
        mode: SCRIPT_TEST_MODES.verifyDeclarations,
        tests,
        comparison: {
          changed: ["lib.ts"],
          declarationChanges: new Set<string>(),
        },
        selectAffected: () => ({ files: [], skipped: tests.length }),
      }),
    ).toEqual({
      selection: {
        files: tests,
        skipped: 0,
        reason: "every declaration is verified",
      },
      traced: tests,
    });
  });
});

describe("repository script test census", () => {
  test("declaration verification runs every unlisted test exactly once", () => {
    const root = path.resolve(import.meta.dir, "..");
    const tests = unlistedTests(
      discoverScriptTests(root),
      readCiCheckCommandText(root),
    );
    const depth = Object.keys(depthScriptTests);
    expect(tests.some((file) => depth.includes(file))).toBe(true);
    expect(tests.some((file) => !depth.includes(file))).toBe(true);
    expect(verificationOrder(tests, depth).toSorted()).toEqual(
      tests.toSorted(),
    );
  });

  // timeout: the census parses every unlisted test's full repository import closure.
  test("unlisted tests have a resolvable closure or global inputs", () => {
    const root = path.resolve(import.meta.dir, "..");
    const tests = unlistedTests(
      discoverScriptTests(root),
      readCiCheckCommandText(root),
    );
    const selection = selectAffectedScriptTests({
      tests,
      changed: ["docs/changelog/selection-proof.md"],
      root,
      inputs: scriptTestInputs.inputs,
      exemptions: scriptTestInputs.noTrackedInputs,
    });
    expect(selection.files).toEqual(
      Object.entries<readonly string[]>(scriptTestInputs.inputs)
        .filter(([, patterns]) => patterns.includes("**"))
        .map(([testFile]) => testFile)
        .filter((testFile) => tests.includes(testFile))
        .toSorted(),
    );
    expect(selection.skipped).toBe(tests.length - selection.files.length);
  }, 30_000);

  test("runs everything when no comparison base is available", () => {
    expect(comparisonBase({})).toBeUndefined();
  });
});
