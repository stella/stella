import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";
import { OVER_MEMORY_EXIT_CODE } from "@stll/scripts/src/test-batch-output-markers";

import apiManifest from "../apps/api/package.json" with { type: "json" };
import { parseGatedTestSelection } from "../apps/api/scripts/gated-test-selection";
import { restrictApiTestFiles } from "../apps/api/scripts/test-file-shards";
import { partitionRunnerArguments } from "../apps/api/scripts/test-path-filters";
import webManifest from "../apps/web/package.json" with { type: "json" };
import { planTestRuns } from "../apps/web/scripts/test-run-plan";
import { allApiTests, type selectApiTestImpact } from "./api-test-impact";
import { testsReachedByHelpers } from "./changed-test-helpers";
import {
  computeChangedFileScope,
  DEFAULT_DETECTORS,
  scopeOutputLines,
} from "./ci-plan-scope";
import {
  annotationData,
  annotationProperty,
  baseHelpers,
  BUDGET_MS,
  executeGate,
  failureAnnotation,
  firstSeedOf,
  gateBudgetMs,
  JOB_REPEAT_WINDOW_MS,
  limitProbePasses,
  MAX_REPEATED_TEST_FILES,
  planRepeats,
  probeLimitsUnderLoad,
  reachedTargets,
  readChangeSizes,
  renderReport,
  REPEATS,
  type Report,
  reportExitCode,
  riskiestTargets,
  runOnce,
  selectTargets,
  type Target,
  trialCommand,
  trialKinds,
} from "./flake-gate";
import { RECORDED_TESTS } from "./flake-gate-failures";
import {
  decodePlanFileList,
  decodePostgresTestSelection,
  encodePlanFileList,
  encodePostgresTestSelection,
} from "./plan-output-codec";
import { SCRIPT_TEST_TIMEOUT_MS } from "./script-test-timeout";

// Markdown reads consume temporary CLI output only.
export const CI_MARKDOWN_READER_INPUTS = [] as const;

test("CI repeats changed tests only on pull requests in one existing test shard", async () => {
  const source = await Bun.file(
    new URL("../.github/workflows/ci.yml", import.meta.url),
  ).text();
  expect(source).toContain("github.event_name == 'pull_request'");
  expect(source).toContain("matrix.shard == 'rest'");
  expect(source).toContain(
    [
      `cat > "$RUNNER_TEMP/changed-files.json" <<'CHANGED_FILES_JSON'\n`,
      "          $",
      "{{ needs.ci-plan.outputs.changed_files }}\n",
      "          CHANGED_FILES_JSON\n",
    ].join(""),
  );
  // The repeats end before the job's timeout: the shard's runner step starts
  // the clock the gate reads.
  expect(source).toContain(
    `run: nproc; free -g; date +CI_T0=%s%3N>>"$GITHUB_ENV"`,
  );
  expect(source).toContain(
    `CHANGED_FILES_PATH="$RUNNER_TEMP/changed-files.json" bun scripts/flake-gate.ts --blocking`,
  );
  expect(source).not.toContain("CHANGED_FILES_JSON: $");
  // Repeated tests read the API runtime and web sources their own jobs
  // generate.
  expect(source).toContain(
    [
      "          bun --cwd=packages/cli run codegen:runtime\n",
      "          bun --cwd=apps/api run generate:capability-runtime\n",
      "          bun --cwd=apps/web run generate:web-sources\n",
      `          cat > "$RUNNER_TEMP/changed-files.json"`,
    ].join(""),
  );
  expect(MAX_REPEATED_TEST_FILES).toBeGreaterThan(0);
  expect(REPEATS).toBe(5);
});

test.each([
  [
    "file.ts: first, second",
    "file.ts: first, second",
    "file.ts%3A first%2C second",
  ],
  [
    "100%\r\n::warning::",
    "100%25%0D%0A::warning::",
    "100%25%0D%0A%3A%3Awarning%3A%3A",
  ],
])(
  "workflow warnings escape data and properties separately: %s",
  (input, data, property) => {
    expect(annotationData(input)).toBe(data);
    expect(annotationProperty(input)).toBe(property);
  },
);

const withFixture = async (run: (root: string) => void | Promise<void>) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "flake-gate-"));
  try {
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: {} }),
    );
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const write = (root: string, file: string, source: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), source);
};
const shuffledTrial = (seed: number) =>
  ({
    kind: "shuffled",
    seed,
  }) as const;
const targetFor = (root: string, file = "fixture.test.ts") =>
  ({
    file,
    cwd: root,
    command: [process.execPath, "test", `./${file}`],
    env: {},
    runner: "bun",
  }) satisfies Target;

test("diff selection repeats changed tests only and preserves package runners and service gates", async () => {
  await withFixture((root) => {
    write(root, "apps/api/package.json", JSON.stringify(apiManifest));
    write(
      root,
      "apps/api/src/unit.test.ts",
      'import {test} from "bun:test"; test("unit",()=>{});',
    );
    write(
      root,
      "apps/api/src/db.test.ts",
      "if (process.env.STELLA_RUN_POSTGRES_TESTS) {}",
    );
    write(root, "apps/api/src/unchanged.test.ts", "");
    write(root, "scripts/direct.spec.ts", "");
    write(root, "scripts/service.postgres.test.ts", "");
    write(
      root,
      "apps/web/e2e/page.spec.ts",
      'import {test} from "@playwright/test";',
    );
    let observed: readonly string[] = [];
    const options = {
      root,
      changed: [
        "apps/api/src/unit.test.ts",
        "apps/api/src/db.test.ts",
        "scripts/direct.spec.ts",
        "scripts/service.postgres.test.ts",
        "apps/web/e2e/page.spec.ts",
        "deleted.test.ts",
      ],
      hasDb: false,
      apiImpact: ({ changed }: Parameters<typeof selectApiTestImpact>[0]) => {
        observed = changed;
        return {
          mode: "selected" as const,
          files: [
            "src/unit.test.ts",
            "src/db.test.ts",
            "src/unchanged.test.ts",
          ],
          shards: 1,
        };
      },
    };
    const selected = selectTargets(options);
    expect(observed).toEqual(options.changed);
    expect(selected.targets.map(({ file }) => file)).toEqual([
      "apps/api/src/unit.test.ts",
      "scripts/direct.spec.ts",
    ]);
    const selectedUnit = selected.targets.at(0);
    if (!selectedUnit || selectedUnit.runner !== "api") {
      throw new TypeError("Expected selected API unit runner");
    }
    expect(selectedUnit.command).toEqual([
      process.execPath,
      "scripts/run-tests.ts",
      "./src/unit.test.ts",
    ]);
    expect(selected.skipped).toEqual(
      expect.arrayContaining([
        { file: "apps/api/src/db.test.ts", reason: "not gated (needs DB)" },
        {
          file: "scripts/service.postgres.test.ts",
          reason: "not gated (needs DB)",
        },
        {
          file: "apps/web/e2e/page.spec.ts",
          reason: "Playwright: not gated in v1",
        },
        { file: "deleted.test.ts", reason: "deleted" },
      ]),
    );
    const withDb = selectTargets({ ...options, hasDb: true }).targets.find(
      ({ file }) => file.endsWith("db.test.ts"),
    );
    if (!withDb || withDb.runner !== "postgres") {
      throw new TypeError("Expected selected Postgres runner");
    }
    expect(withDb.command).toEqual([
      process.execPath,
      apiManifest.ciGateTestRunners["test:postgres"].runner,
      "./src/db.test.ts",
    ]);
    expect(withDb.env).toEqual({
      STELLA_RUN_POSTGRES_TESTS: "true",
      CI_POSTGRES_TEST_SELECTION_ENCODED: encodePostgresTestSelection({
        mode: "selected",
        files: ["src/db.test.ts"],
      }),
      CI_POSTGRES_TEST_SHARD: "",
    });
  });
});

test("the real API manifest selects unit, embedded and Postgres files through their exact owning entries", () => {
  const root = path.resolve(import.meta.dir, "..");
  const unit = "apps/api/scripts/api-test-command.test.ts";
  const local = [
    unit,
    "apps/api/src/handlers/templates/categories.db.test.ts",
    "apps/api/src/handlers/templates/list-pagination.integration.test.ts",
    "apps/api/src/handlers/sharepoint/set-capabilities.postgres.test.ts",
  ];
  const postgres = "apps/api/src/db/prod-parity.postgres.test.ts";
  // The regression must reach the compound script and service wrapper from the repository.
  expect(apiManifest.scripts.test).toContain("bun run generate:runtime &&");
  expect(apiManifest.scripts["generate:runtime"]).toContain(
    "bun --cwd=../../packages/cli run codegen:runtime &&",
  );
  expect(apiManifest.scripts.test).toContain("&& bun scripts/run-tests.ts");
  expect(apiManifest.scripts["test:postgres"]).toBe(
    `bun ${apiManifest.ciGateTestRunners["test:postgres"].runner}`,
  );
  const options = {
    root,
    changed: [...local, postgres],
    hasDb: true,
    apiImpact: allApiTests,
  };
  const selected = selectTargets(options);
  expect(selected.skipped).toEqual([]);
  expect(selected.targets.map(({ file }) => file).toSorted()).toEqual(
    [...local, postgres].toSorted(),
  );
  for (const target of selected.targets) {
    const relative = target.file.slice("apps/api/".length);
    const isPostgres = target.file === postgres;
    expect(target.runner).toBe(isPostgres ? "postgres" : "api");
    if (target.runner !== "api" && target.runner !== "postgres") {
      throw new TypeError("Expected API runner");
    }
    expect(target.cwd).toBe(path.join(root, "apps/api"));
    expect(target.command).toEqual([
      process.execPath,
      isPostgres
        ? apiManifest.ciGateTestRunners["test:postgres"].runner
        : "scripts/run-tests.ts",
      `./${relative}`,
    ]);
    const argv = trialCommand(target, shuffledTrial(37)).slice(2);
    expect(partitionRunnerArguments(argv)).toEqual({
      patterns: [`./${relative}`],
      bunArguments: ["--rerun-each=1", "--randomize", "--seed=37"],
    });
    expect(
      trialCommand(target, { kind: "repeated-in-process", seed: 1 }),
    ).toContain("--rerun-each=2");
    const discovered = [relative, "src/unchanged.test.ts"];
    if (isPostgres) {
      expect(
        parseGatedTestSelection(
          JSON.stringify(
            decodePostgresTestSelection(
              target.env["CI_POSTGRES_TEST_SELECTION_ENCODED"] ??
                panic("Missing encoded Postgres test selection"),
            ),
          ),
          discovered,
        ),
      ).toEqual({
        mode: "selected",
        files: [relative],
      });
      expect(target.env["CI_POSTGRES_TEST_SHARD"]).toBe("");
      expect(
        target.env[apiManifest.ciGateTestRunners["test:postgres"].gate],
      ).toBe(apiManifest.ciGateTestRunners["test:postgres"].gateValue);
    } else {
      expect(
        restrictApiTestFiles(
          discovered,
          encodePlanFileList(
            decodePlanFileList(
              target.env["API_TEST_FILES_ENCODED"] ??
                panic("Missing encoded API test selection"),
            ),
          ),
        ),
      ).toEqual([relative]);
      expect(target.env["API_TEST_SHARD"]).toBe("");
    }
  }
  const withoutDb = selectTargets({ ...options, hasDb: false });
  expect(withoutDb.targets).toEqual(
    selected.targets.filter(({ file }) => file !== postgres),
  );
  expect(withoutDb.skipped).toEqual([
    { file: postgres, reason: "not gated (needs DB)" },
  ]);
});

test("a lint fixture named like a test is skipped, never run", async () => {
  await withFixture((root) => {
    const fixture = ".oxlint-plugins/__fixtures__/a-rule.fixture.test.ts";
    const pluginTest = ".oxlint-plugins/__tests__/a-rule.test.ts";
    write(root, fixture, "export const fixture = 1;\n");
    write(root, pluginTest, "");
    const selected = selectTargets({
      root,
      changed: [fixture, pluginTest],
      hasDb: false,
    });
    expect(selected.skipped).toEqual([
      { file: fixture, reason: "lint fixture: linted, never run" },
    ]);
    expect(selected.targets.map(({ file }) => file)).toEqual([pluginTest]);
  });
});

test("the web entry retains file scoping and its DOM isolation with seeded trial flags", async () => {
  await withFixture((root) => {
    expect(webManifest.scripts.test).toContain("&& bun scripts/run-tests.ts");
    write(root, "apps/web/package.json", JSON.stringify(webManifest));
    const file = "apps/web/src/selected.dom.test.tsx";
    write(root, file, "");
    const selected = selectTargets({ root, changed: [file], hasDb: false });
    expect(selected.skipped).toEqual([]);
    const target = selected.targets.at(0);
    if (!target) {
      throw new TypeError("Expected explicit web file target");
    }
    expect(target.runner).toBe("web");
    if (target.runner !== "web") {
      throw new TypeError("Expected web runner");
    }
    expect(target.command).toEqual([
      process.execPath,
      "scripts/run-tests.ts",
      "./src/selected.dom.test.tsx",
    ]);
    expect(trialKinds(target, { hasLoad: true })).toEqual([
      "shuffled",
      "late-react-work",
      "under-load",
      "shuffled",
      "shuffled",
    ]);
    const late = planTestRuns({
      argv: trialCommand(target, { kind: "late-react-work", seed: 43 }).slice(
        2,
      ),
      pathKind: () => "file",
      testFilesIn: () => {
        throw new TypeError("A selected file must not expand directories");
      },
    });
    expect(late.runs.at(0)?.args).toContainEqual(
      expect.stringMatching(/^--preload=\/.*late-react-work-preload\.ts$/u),
    );
    const plan = planTestRuns({
      argv: trialCommand(target, shuffledTrial(43)).slice(2),
      pathKind: () => "file",
      testFilesIn: () => {
        throw new TypeError("A selected file must not expand directories");
      },
    });
    expect(plan).toEqual({
      runs: [
        {
          label: "dom",
          args: [
            "--isolate",
            "./src/selected.dom.test.tsx",
            "--rerun-each=1",
            "--randomize",
            "--seed=43",
          ],
          scope: { kind: "files", files: ["src/selected.dom.test.tsx"] },
        },
      ],
      missingPaths: [],
    });
  });
});

test.each(["api", "web"] as const)(
  "%s trials require nonzero Bun test execution",
  async (runner) => {
    await withFixture(async (root) => {
      write(
        root,
        "fixture.test.ts",
        'import {test} from "bun:test"; test("runs", () => {});',
      );
      const target = { ...targetFor(root), runner };
      expect(
        await runOnce({ target, trial: shuffledTrial(11), timeoutMs: 10_000 }),
      ).toMatchObject({
        passed: true,
        ranTests: true,
      });
      write(root, "empty.ts", 'console.log("0 pass");');
      expect(
        await runOnce({
          target: { ...target, command: [process.execPath, "empty.ts"] },
          trial: shuffledTrial(11),
          timeoutMs: 10_000,
        }),
      ).toMatchObject({ passed: false, status: 0, ranTests: false });
    });
  },
);

test("a Bun file whose every test is skipped on this runner is not gated", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "fixture.test.ts",
      'import {test} from "bun:test"; test.skipIf(true)("needs a browser", () => {});',
    );
    expect(
      await runOnce({
        target: targetFor(root),
        trial: shuffledTrial(11),
        timeoutMs: 10_000,
      }),
    ).toEqual({
      type: "no-tests",
      reason: "not gated (every test is skipped on this runner)",
    });
    write(
      root,
      "fixture.test.ts",
      'import {test} from "bun:test"; test.skipIf(true)("needs a browser", () => {}); test("runs", () => {});',
    );
    expect(
      await runOnce({
        target: targetFor(root),
        trial: shuffledTrial(11),
        timeoutMs: 10_000,
      }),
    ).toMatchObject({
      type: "executed",
      passed: true,
      ranTests: true,
    });
  });
});

test("a failed Bun trial exposes its captured failure without changing its verdict", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "fixture.test.ts",
      'import {expect,test} from "bun:test"; test("visible trial reason",()=>expect("actual").toBe("expected"));',
    );
    const diagnostics: string[] = [];
    const outcome = await runOnce({
      target: targetFor(root),
      trial: shuffledTrial(11),
      timeoutMs: 10_000,
      onFailureOutput: (output) => {
        diagnostics.push(output);
      },
    });
    expect(outcome).toMatchObject({ passed: false, status: 1, ranTests: true });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("visible trial reason");
    expect(diagnostics[0]).toContain('"expected"');
  });
});

test("the report keeps a failed test's error when later tests print a lot", async () => {
  await withFixture(async (root) => {
    // More than the kept end of the output, whichever test runs last.
    write(
      root,
      "fixture.test.ts",
      `import {expect,test} from "bun:test";
test("fails early", () => { expect("actual").toBe("expected"); });
for (let index = 0; index < 20; index += 1) {
  test("prints " + index, () => { console.error("noise ".repeat(12_000)); });
}`,
    );
    const report = await executeGate({
      targets: [targetFor(root)],
      skipped: [],
      run: async (options) => await runOnce({ ...options, timeoutMs: 10_000 }),
    });
    const [result] = report.results;
    expect(Object.keys(result?.failureDetails ?? {})).toEqual(["fails early"]);
    const detail = result?.failureDetails?.["fails early"];
    expect(detail).toContain("expect(received).toBe(expected)");
    expect(detail).toContain('Expected: "expected"');
    expect(detail).toContain('Received: "actual"');
    expect(detail).toContain("fixture.test.ts:2");
  });
});

test("the gate reports bounded output only for the first failed trial of each file", async () => {
  let elapsed = 0;
  const diagnostics: string[] = [];
  const report = await executeGate({
    targets: [
      targetFor(".", "first.test.ts"),
      targetFor(".", "second.test.ts"),
    ],
    skipped: [],
    now: () => elapsed,
    reportFailureOutput: (output) => {
      diagnostics.push(output);
    },
    run: async ({ trial: { seed }, onFailureOutput }) => {
      elapsed += 1;
      if (seed > 1) {
        onFailureOutput?.(`${"x".repeat(32_768)}failure seed ${seed}`);
      }
      return {
        type: "executed",
        passed: seed === 1,
        status: seed === 1 ? 0 : 1,
        ranTests: true,
        failedTests: seed === 1 ? [] : ["fixture"],
      };
    },
  });
  expect(diagnostics).toHaveLength(2);
  for (const [index, output] of diagnostics.entries()) {
    expect(output).toContain(index === 0 ? "first.test.ts" : "second.test.ts");
    expect(output).toContain("seed 2");
    expect(output).toEndWith("failure seed 2\n");
    expect(output.length).toBeLessThan(16_512);
  }
  expect(
    report.results.map(({ runs, failures }) => ({ runs, failures })),
  ).toEqual([
    { runs: REPEATS, failures: REPEATS - 1 },
    { runs: REPEATS, failures: REPEATS - 1 },
  ]);
  expect(reportExitCode(report, true)).toBe(1);
});

test("files outside a package test script directory filter are skipped", async () => {
  await withFixture((root) => {
    write(
      root,
      "apps/visual-preview/package.json",
      JSON.stringify({
        name: "@stll/visual-preview",
        scripts: { test: "bun test src", "test:browser": "bun test browser" },
      }),
    );
    write(
      root,
      "apps/visual-preview/browser/render.test.ts",
      'import { test } from "bun:test";\ntest("browser", () => {});\n',
    );
    write(
      root,
      "apps/visual-preview/src/unit.test.ts",
      'import { test } from "bun:test";\ntest("unit", () => {});\n',
    );
    const { targets, skipped } = selectTargets({
      root,
      changed: [
        "apps/visual-preview/browser/render.test.ts",
        "apps/visual-preview/src/unit.test.ts",
      ],
      hasDb: false,
    });
    expect(targets.map(({ file }) => file)).toEqual([
      "apps/visual-preview/src/unit.test.ts",
    ]);
    expect(skipped).toEqual([
      {
        file: "apps/visual-preview/browser/render.test.ts",
        reason: "not gated (excluded by package test script)",
      },
    ]);
  });
});

test("fixture strings and comments do not classify a Bun test as Playwright", async () => {
  await withFixture((root) => {
    write(
      root,
      "fixture.test.ts",
      `import {test} from "bun:test";
const example = 'import {test} from "@playwright/test";';
// import {test} from "playwright/test";
test("fixture text", () => {});
`,
    );
    const selected = selectTargets({
      root,
      changed: ["fixture.test.ts"],
      hasDb: false,
    });
    expect(selected.targets.map(({ file }) => file)).toEqual([
      "fixture.test.ts",
    ]);
    expect(selected.skipped).toEqual([]);
  });
});

test("mixed runtime packages select their Bun-only command", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "packages/mixed/package.json",
      JSON.stringify({
        scripts: {
          test: "bun run test:bun && cargo test",
          "test:bun": "bun test",
        },
      }),
    );
    write(
      root,
      "packages/mixed/unit.test.ts",
      'import {test} from "bun:test"; test("unit", () => {});',
    );
    const target = selectTargets({
      root,
      changed: ["packages/mixed/unit.test.ts"],
      hasDb: false,
    }).targets.at(0);
    if (!target || target.runner !== "bun") {
      throw new TypeError("Expected Bun-only target");
    }
    expect(target.command).toEqual([
      process.execPath,
      "test",
      "./unit.test.ts",
    ]);
    expect(
      await runOnce({ target, trial: shuffledTrial(1), timeoutMs: 10_000 }),
    ).toMatchObject({
      type: "executed",
      passed: true,
    });
  });
});

test("selected files replace package directory filters and exclude failing siblings", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "packages/filtered/package.json",
      JSON.stringify({ scripts: { "test:bun": "bun test src" } }),
    );
    write(
      root,
      "packages/filtered/src/selected.test.ts",
      'import {expect,test} from "bun:test"; test("changed", () => expect(true).toBe(true));',
    );
    write(
      root,
      "packages/filtered/src/sibling.test.ts",
      'import {expect,test} from "bun:test"; test("unchanged failure", () => expect(true).toBe(false));',
    );
    const target = selectTargets({
      root,
      changed: ["packages/filtered/src/selected.test.ts"],
      hasDb: false,
    }).targets.at(0);
    if (!target) {
      throw new TypeError("Expected selected target");
    }
    expect(
      await runOnce({ target, trial: shuffledTrial(1), timeoutMs: 10_000 }),
    ).toMatchObject({
      type: "executed",
      passed: true,
    });
  });
});

test("package ignore patterns keep dedicated tests out of normal repeat trials", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "packages/filtered/package.json",
      JSON.stringify({
        scripts: {
          test: "bun test src --path-ignore-patterns '**/*.property.test.ts'",
        },
      }),
    );
    const eligible = "packages/filtered/src/ordinary.test.ts";
    const dedicated = "packages/filtered/src/nested/edition.property.test.ts";
    for (const file of [eligible, dedicated]) {
      write(
        root,
        file,
        'import {test} from "bun:test"; test("case", () => {});',
      );
    }
    const selected = selectTargets({
      root,
      changed: [eligible, dedicated],
      hasDb: false,
    });
    expect(selected.targets.map(({ file }) => file)).toEqual([eligible]);
    expect(selected.skipped).toEqual([
      {
        file: dedicated,
        reason: "not gated (excluded by package test script)",
      },
    ]);
  });
});

test("Cargo target exclusions are reported once as not gated", async () => {
  const target = {
    file: "src/windows/tests.rs",
    cwd: "/fixture",
    env: {},
    crate: "fixture",
    module: "windows::tests",
    runner: "rust",
  } as const satisfies Target;
  let calls = 0;
  const report = await executeGate({
    targets: [target],
    skipped: [],
    run: async () => {
      calls += 1;
      return {
        type: "no-tests",
        reason: "not gated (no tests in module windows::tests)",
      };
    },
  });
  expect(calls).toBe(1);
  expect(report.results).toEqual([]);
  expect(report.skipped).toEqual([
    {
      file: target.file,
      reason: "not gated (no tests in module windows::tests)",
    },
  ]);
  expect(reportExitCode(report, true)).toBe(0);
});

test("allocation never exceeds remaining cost and reduces the slowest files first", () => {
  const measured = [1, 17, 1000, 70_000].map((durationMs) => ({
    file: String(durationMs),
    durationMs,
  }));
  for (const budget of [0, 1, 20, 20_000, BUDGET_MS]) {
    const plan = planRepeats(measured, budget);
    const cost = measured.reduce(
      (sum, { file, durationMs }) =>
        sum + ((plan.get(file) ?? 1) - 1) * durationMs,
      0,
    );
    expect(cost).toBeLessThanOrEqual(budget);
    const counts = measured.map(({ file }) => plan.get(file) ?? 0);
    expect(counts.every((count) => count >= 1 && count <= REPEATS)).toBe(true);
    expect(counts).toEqual(counts.toSorted((a, b) => b - a));
  }
  expect(() => planRepeats([{ file: "invalid", durationMs: 0 }], 1)).toThrow(
    "positive finite duration",
  );
});

test("selected package commands retain their configured preload and shuffled runner flags", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "packages/unit/package.json",
      JSON.stringify({ scripts: { test: "bun test --preload ./preload.ts" } }),
    );
    write(
      root,
      "packages/unit/preload.ts",
      'process.env["FLAKE_GATE_FIXTURE_PRELOADED"] = "yes";',
    );
    write(
      root,
      "packages/unit/unit.test.ts",
      'import {expect,test} from "bun:test"; test("preloaded", () => expect(process.env["FLAKE_GATE_FIXTURE_PRELOADED"]).toBe("yes"));',
    );
    const target = selectTargets({
      root,
      changed: ["packages/unit/unit.test.ts"],
      hasDb: false,
    }).targets.at(0);
    if (!target) {
      throw new TypeError("Expected selected fixture");
    }
    expect(
      await runOnce({ target, trial: shuffledTrial(7), timeoutMs: 10_000 }),
    ).toMatchObject({
      passed: true,
      ranTests: true,
      status: 0,
    });
  });
});

test("actual elapsed budget includes probes and stops repeat execution", async () => {
  let elapsed = 0;
  const timeouts: number[] = [];
  const report = await executeGate({
    targets: [
      targetFor("/fixture", "a.test.ts"),
      targetFor("/fixture", "b.test.ts"),
    ],
    skipped: [],
    budgetMs: 100,
    now: () => elapsed,
    run: async ({ timeoutMs }) => {
      timeouts.push(timeoutMs);
      elapsed += Math.min(60, timeoutMs);
      return {
        type: "executed",
        passed: true,
        status: 0,
        ranTests: true,
        failedTests: [],
      };
    },
  });
  expect(timeouts).toEqual([100, 40]);
  expect(report.elapsedMs).toBe(100);
  expect(report.results.map(({ runs }) => runs)).toEqual([1, 1]);
});

test.each([
  {
    cut: "at 1.2 times its first run is inconclusive",
    budgetMs: 220,
    failures: 0,
    row: "| a.test.ts | 2 | 1 | 0 | iteration 2 inconclusive (cut by the budget at 1.2 times the first run); reduced repeats (cost cap); time limits not checked (one run) |",
  },
  {
    cut: "just below 3 times its first run is inconclusive",
    budgetMs: 399,
    failures: 0,
    row: "| a.test.ts | 3 | 1 | 0 | iteration 2 inconclusive (cut by the budget at 2.9 times the first run); reduced repeats (cost cap); time limits not checked (one run) |",
  },
  {
    cut: "at 3 times its first run fails as a hang",
    budgetMs: 400,
    failures: 1,
    row: "| a.test.ts | 4 | 2 | 1 | failed iterations 2; stopped before the plan (cost cap); reduced repeats (cost cap) |",
  },
  {
    cut: "past 3 times its first run fails as a hang",
    budgetMs: 1000,
    failures: 1,
    row: "| a.test.ts | 5 | 2 | 1 | failed iterations 2; stopped before the plan (cost cap) |",
  },
])("a repeat the budget ends $cut", async ({ budgetMs, failures, row }) => {
  let elapsed = 0;
  const printed: string[] = [];
  const report = await executeGate({
    targets: [targetFor("/fixture", "a.test.ts")],
    skipped: [],
    budgetMs,
    now: () => elapsed,
    reportFailureOutput: (output) => {
      printed.push(output);
    },
    // The first run takes 100 ms; its repeat never ends by itself.
    run: async ({
      trial: { seed },
      timeoutMs,
      onDeadline,
      onFailureOutput,
    }) => {
      if (seed === 1) {
        elapsed += 100;
        return await Promise.resolve({
          type: "executed",
          passed: true,
          status: 0,
          ranTests: true,
          failedTests: [],
        });
      }
      elapsed += timeoutMs;
      onDeadline?.();
      onFailureOutput?.("deadline expired");
      return await Promise.resolve({
        type: "executed",
        passed: false,
        status: 124,
        ranTests: false,
        failedTests: [],
      });
    },
  });
  expect(renderReport(report)).toContain(row);
  expect(reportExitCode(report, true)).toBe(failures);
  // An inconclusive repeat is never announced as a failed trial.
  expect(printed).toHaveLength(failures);
});

/** Runs the gate over files whose every run takes exactly its given time. */
const steadyGate = async (durations: readonly number[], budgetMs: number) => {
  let elapsed = 0;
  const targets: readonly Target[] = durations.map((_, index) =>
    targetFor("/fixture", `${String(index)}.test.ts`),
  );
  return await executeGate({
    targets,
    skipped: [],
    budgetMs,
    now: () => elapsed,
    run: async ({ target }) => {
      elapsed += durations.at(targets.indexOf(target)) ?? 0;
      return await Promise.resolve({
        type: "executed",
        passed: true,
        status: 0,
        ranTests: true,
        failedTests: [],
      });
    },
  });
};

test("a 100 s file in a 300 s budget is repeated, and the report says why not more often", async () => {
  const report = await steadyGate([100_000], 300_000);
  expect(renderReport(report)).toContain(
    "| 0.test.ts | 3 | 3 | 0 | reduced repeats (cost cap) |",
  );
  expect(reportExitCode(report, true)).toBe(0);
});

test("files that keep their measured time run every repeat planned for them, in any order", async () => {
  await assertProperty(
    "files that keep their measured time run every repeat planned for them, in any order",
    fc.property(
      fc.array(fc.integer({ min: 1, max: 120_000 }), {
        minLength: 1,
        maxLength: MAX_REPEATED_TEST_FILES,
      }),
      async (durations) => {
        const report = await steadyGate(durations, BUDGET_MS);
        for (const { planned, runs } of report.results) {
          expect(runs).toBe(planned);
        }
      },
    ),
  );
});

test("each test's failing trials are counted for the flaky-test history", async () => {
  const failing = [["math > adds"], [], ["math > adds", "math > divides"]];
  let trial = 0;
  const report = await executeGate({
    targets: [targetFor("/fixture", "a.test.ts")],
    skipped: [],
    run: async () => {
      const failedTests = failing[trial % failing.length] ?? [];
      trial += 1;
      return {
        type: "executed",
        passed: failedTests.length === 0,
        status: failedTests.length === 0 ? 0 : 1,
        ranTests: true,
        failedTests,
      };
    },
  });
  const [result] = report.results;
  expect(result?.runs).toBe(REPEATS);
  const expected: Record<string, number> = {};
  for (let index = 0; index < REPEATS; index += 1) {
    for (const name of failing[index % failing.length] ?? []) {
      expected[name] = (expected[name] ?? 0) + 1;
    }
  }
  expect(result?.failedTests).toEqual(expected);
});

test("a Bun trial reports the names of the tests that failed in it", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "flake-gate-names-"));
  try {
    mkdirSync(path.join(root, "packages/unit"), { recursive: true });
    writeFileSync(
      path.join(root, "packages/unit/package.json"),
      JSON.stringify({ name: "unit", scripts: { test: "bun test" } }),
    );
    writeFileSync(
      path.join(root, "packages/unit/unit.test.ts"),
      'import { describe, expect, test } from "bun:test";\ndescribe("math", () => {\n  test("adds", () => expect(1 + 1).toBe(3));\n  test("subtracts", () => expect(1 - 1).toBe(0));\n});\n',
    );
    const target = selectTargets({
      root,
      changed: ["packages/unit/unit.test.ts"],
      hasDb: false,
    }).targets.at(0);
    if (!target) {
      throw new TypeError("Expected selected fixture");
    }
    expect(
      await runOnce({ target, trial: shuffledTrial(3), timeoutMs: 10_000 }),
    ).toMatchObject({
      passed: false,
      failedTests: ["math > adds"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reports preserve reduced coverage and failures and only blocking mode fails", () => {
  const report: Report = {
    cleanup: {
      type: "best-effort",
      platform: "darwin",
      note: "cleanup: best-effort",
    },
    results: [
      {
        file: "a|b.test.ts",
        runs: 3,
        failures: 1,
        failedIterations: [2],
        failedTests: { adds: 1 },
        durationMs: 10,
        planned: 3,
      },
    ],
    skipped: [{ file: "db.test.ts", reason: "not gated (needs DB)" }],
    errors: [],
    elapsedMs: 100,
  };
  const markdown = renderReport(report);
  expect(markdown).toContain("a\\|b.test.ts");
  expect(markdown).toContain(
    "| 3 | 3 | 1 | failed iterations 2; reduced repeats (cost cap) |",
  );
  expect(markdown).toContain("not gated (needs DB)");
  expect(markdown).toContain("cleanup: best-effort");
  expect(reportExitCode(report, false)).toBe(0);
  expect(reportExitCode(report, true)).toBe(1);
  expect(reportExitCode({ ...report, results: [] }, true)).toBe(0);
  expect(
    reportExitCode(
      { ...report, results: [], errors: ["runner unavailable"] },
      true,
    ),
  ).toBe(1);
});

test("repeat runs never overlap across files", async () => {
  let active = 0;
  let peak = 0;
  const report = await executeGate({
    targets: [
      targetFor("/fixture", "a.test.ts"),
      targetFor("/fixture", "b.test.ts"),
    ],
    skipped: [],
    run: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return {
        type: "executed",
        passed: true,
        status: 0,
        ranTests: true,
        failedTests: [],
      };
    },
  });
  expect(report.results.map(({ runs }) => runs)).toEqual([REPEATS, REPEATS]);
  expect(peak).toBe(1);
});

test("five shuffled iterations name the failing iteration", async () => {
  const report = await executeGate({
    targets: [targetFor("/fixture")],
    skipped: [],
    run: async ({ trial: { seed } }) => ({
      type: "executed",
      passed: seed !== 3,
      status: seed === 3 ? 1 : 0,
      ranTests: true,
      failedTests: seed === 3 ? ["fails on the third shuffle"] : [],
    }),
  });
  const result = report.results.at(0);
  expect(result?.runs).toBe(REPEATS);
  expect(result?.failedIterations).toEqual([3]);
  expect(reportExitCode(report, true)).toBe(1);
});

test("the real runner detects order dependence and rejects zero-test success", async () => {
  await withFixture(async (root) => {
    // The dependent test passes only after every preparer, so most shuffled
    // orders fail it.
    write(
      root,
      "fixture.test.ts",
      `import {expect,test} from "bun:test";
let prepared = 0;
test("prepare a", () => { prepared += 1; });
test("prepare b", () => { prepared += 1; });
test("prepare c", () => { prepared += 1; });
test("requires preparation", () => { expect(prepared).toBe(3); });
`,
    );
    const fixtureOutput: string[] = [];
    const report = await executeGate({
      targets: [targetFor(root)],
      skipped: [],
      reportFailureOutput: (output) => {
        fixtureOutput.push(output);
      },
    });
    const result = report.results.at(0);
    expect(result?.runs).toBe(REPEATS);
    expect(result?.failures).toBeGreaterThan(0);
    expect(reportExitCode(report, true)).toBe(1);
    expect(fixtureOutput).toHaveLength(1);
    expect(fixtureOutput[0]?.includes("(fail) requires preparation")).toBe(
      true,
    );
    expect(fixtureOutput[0]?.includes("error:")).toBe(true);
    write(root, "empty.test.ts", "export {};\n");
    expect(
      await runOnce({
        target: targetFor(root, "empty.test.ts"),
        trial: shuffledTrial(1),
        timeoutMs: 10_000,
      }),
    ).toMatchObject({ type: "executed", passed: false });
  });
}, 30_000);

test("a file that fails only on its second pass in one process is found with a budget for one run", async () => {
  await withFixture(async (root) => {
    // The shared module loads once per process, the test file once per pass.
    write(root, "shared.ts", "export const passes: string[] = [];\n");
    write(
      root,
      "fixture.test.ts",
      `import {expect,test} from "bun:test";
import {passes} from "./shared";
test("starts clean", () => { expect(passes.push("pass")).toBe(1); });
`,
    );
    let elapsed = 0;
    const report = await executeGate({
      targets: [targetFor(root)],
      skipped: [],
      budgetMs: 100,
      now: () => elapsed,
      reportFailureOutput: () => undefined,
      run: async (options) => {
        elapsed += 100;
        return await runOnce({ ...options, timeoutMs: 10_000 });
      },
    });
    expect(report.results).toMatchObject([
      { runs: 1, failures: 1, failedTests: { "starts clean": 1 } },
    ]);
    expect(reportExitCode(report, true)).toBe(1);
  });
});

/** An API runner that runs the file, then reports `peaks[passes]` MB and its own verdict on them. */
const apiRunnerFixture = (
  root: string,
  peaks: { onePass: number; twoPasses: number },
): Target => {
  write(
    root,
    "run-tests.ts",
    `import { apiBatchPeakLine, OVER_MEMORY_EXIT_CODE } from ${JSON.stringify(path.join(import.meta.dirname, "../packages/scripts/src/test-batch-output-markers.ts"))};
const flags = process.argv.slice(2);
const child = Bun.spawnSync([process.execPath, "test", ...flags], { stdout: "inherit", stderr: "inherit" });
const peakMb = flags.includes("--rerun-each=2") ? ${peaks.twoPasses} : ${peaks.onePass};
console.log(apiBatchPeakLine({ executionMode: "shared-process", fileCount: 1, peakMb, budgetMb: 2560 }));
process.exit(child.exitCode !== 0 ? child.exitCode : peakMb > 2560 ? OVER_MEMORY_EXIT_CODE : 0);
`,
  );
  return {
    runner: "api",
    file: "fixture.test.ts",
    cwd: root,
    env: {},
    command: [process.execPath, "run-tests.ts", "./fixture.test.ts"],
  };
};

const gateApiFixture = async (
  root: string,
  peaks: { onePass: number; twoPasses: number },
) =>
  await executeGate({
    targets: [apiRunnerFixture(root, peaks)],
    skipped: [],
    budgetMs: 60_000,
    reportFailureOutput: () => {},
  });

test("two passes over the memory budget for one are reported, not failed", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "fixture.test.ts",
      'import {test} from "bun:test"; test("passes", () => {});',
    );
    const report = await gateApiFixture(root, {
      onePass: 1900,
      twoPasses: 2722,
    });
    expect(report.results).toMatchObject([
      {
        runs: REPEATS,
        failures: 0,
        judgedRuns: REPEATS,
        onePassPeakMb: 1900,
        twoPassesOverMemory: { peakMb: 2722, budgetMb: 2560 },
      },
    ]);
    expect(reportExitCode(report, true)).toBe(0);
    expect(renderReport(report)).toContain(
      "peaked at 2722 MB in two passes in one process, over the 2560 MB budget for one pass; one pass peaked at 1900 MB",
    );
  });
});

test("one pass over the memory budget fails the gate and names memory", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "fixture.test.ts",
      'import {test} from "bun:test"; test("passes", () => {});',
    );
    const report = await gateApiFixture(root, {
      onePass: 2561,
      twoPasses: 2722,
    });
    expect(report.results).toMatchObject([
      { failures: REPEATS - 1, failedIterations: [2, 3, 4, 5] },
    ]);
    expect(reportExitCode(report, true)).toBe(1);
    expect(renderReport(report)).toContain(
      "every test passed, but one pass of the file peaked at 2561 MB, over its 2560 MB budget",
    );
  });
});

test("a test that fails in the second pass fails the gate, whatever the memory", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "fixture.test.ts",
      `import {expect,test} from "bun:test";
globalThis.passes ??= [];
test("starts clean", () => { expect(globalThis.passes.push("pass")).toBe(1); });`,
    );
    const report = await gateApiFixture(root, {
      onePass: 1900,
      twoPasses: 2722,
    });
    expect(report.results).toMatchObject([
      {
        failures: 1,
        failedIterations: [1],
        failedTests: { "starts clean": 1 },
      },
    ]);
    expect(report.results[0]?.twoPassesOverMemory).toBeUndefined();
    expect(reportExitCode(report, true)).toBe(1);
  });
});

const MEMORY_TRIAL = {
  runner: "api",
  peakMb: 2722,
  stdout: "",
  stderr: "",
  report:
    '<testsuites><testsuite><testcase name="passes" file="fixture.test.ts" time="0.1" /></testsuite></testsuites>',
} as const;

// Each row changes one thing about a trial that the first row excuses.
test.each([
  { title: "a complete run", excused: true },
  {
    title: "a passing test that prints a failure line",
    excused: true,
    stdout: "(fail) example [1.00ms]",
  },
  { title: "a peak within the budget", peakMb: 2560 },
  { title: "no peak", peakMb: undefined },
  { title: "no report", report: undefined },
  { title: "a report without tests", report: "<testsuites></testsuites>" },
  {
    title: "a report whose tests were all skipped",
    report:
      '<testsuites><testsuite><testcase name="skips" file="fixture.test.ts" time="0"><skipped /></testcase></testsuite></testsuites>',
  },
  {
    title: "a report with a failure",
    report:
      '<testsuites><testsuite><testcase name="fails" file="fixture.test.ts" time="0.1"><failure type="AssertionError" /></testcase></testsuite></testsuites>',
  },
  { title: "the Postgres runner", runner: "postgres" as const },
  {
    title: "a peak on standard error only",
    peakMb: undefined,
    stderr: "shared-process batch (1 files) peak RSS: 2722 MB (budget 2560 MB)",
  },
])(
  "the memory status excuses two passes only with proof: $title",
  async ({ title: _title, excused = false, ...changes }) => {
    const trial = { ...MEMORY_TRIAL, ...changes };
    await withFixture(async (root) => {
      write(
        root,
        "run-tests.ts",
        `import { writeFileSync } from "node:fs";
import { apiBatchPeakLine } from ${JSON.stringify(path.join(import.meta.dirname, "../packages/scripts/src/test-batch-output-markers.ts"))};
const { peakMb, report, stdout, stderr } = ${JSON.stringify(trial)};
const reportFlag = "--reporter-outfile=";
const reportPath = process.argv.find((flag) => flag.startsWith(reportFlag)).slice(reportFlag.length);
if (report !== undefined) writeFileSync(reportPath, report);
console.log(stdout + "\\n1 pass");
if (peakMb !== undefined) console.log(apiBatchPeakLine({ executionMode: "shared-process", fileCount: 1, peakMb, budgetMb: 2560 }));
console.error(stderr);
process.exit(${OVER_MEMORY_EXIT_CODE});
`,
      );
      expect(
        await runOnce({
          target: {
            runner: trial.runner,
            file: "fixture.test.ts",
            cwd: root,
            env: {},
            command: [process.execPath, "run-tests.ts"],
          },
          trial: { kind: "repeated-in-process", seed: 1 },
          timeoutMs: 10_000,
        }),
      ).toMatchObject({
        type: "executed",
        passed: excused,
        // The report names memory as the reason only when this is set.
        onlyOverMemory: excused ? { peakMb: 2722, budgetMb: 2560 } : undefined,
      });
    });
  },
);

test("the runner's peak counts, whatever a test writes to standard error", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "fixture.test.ts",
      `import {test} from "bun:test";
test("prints", () => { console.error("shared-process batch (1 files) peak RSS: 1 MB (budget 2560 MB)"); });`,
    );
    const report = await gateApiFixture(root, {
      onePass: 1900,
      twoPasses: 2722,
    });
    expect(report.results).toMatchObject([
      {
        failures: 0,
        onePassPeakMb: 1900,
        twoPassesOverMemory: { peakMb: 2722, budgetMb: 2560 },
      },
    ]);
  });
});

test("the report names each file that never ran twice in one process", async () => {
  let elapsed = 0;
  const passed = {
    type: "executed",
    passed: true,
    status: 0,
    ranTests: true,
    failedTests: [],
  } as const;
  const report = await executeGate({
    targets: ["a.test.ts", "b.dom.test.tsx", "c.test.ts", "d.test.ts"].map(
      (file) => targetFor("/fixture", file),
    ),
    skipped: [],
    budgetMs: 10_000,
    now: () => elapsed,
    // The third file is still running when the budget ends.
    run: async ({ target, timeoutMs, onDeadline }) => {
      if (target.file !== "c.test.ts") {
        elapsed += 1000;
        return await Promise.resolve(passed);
      }
      elapsed += timeoutMs;
      onDeadline?.();
      return await Promise.resolve({ ...passed, passed: false, status: 124 });
    },
  });
  const rows = renderReport(report).split("\n");
  const row = (file: string) =>
    rows.find((line) => line.startsWith(`| ${file} |`));
  const never = "never run twice in one process";
  expect(row("a.test.ts")).not.toContain(never);
  expect(row("b.dom.test.tsx")).toContain(`${never} (DOM file)`);
  expect(row("c.test.ts")).toBe(
    `| c.test.ts | 0 | 0 | 0 | not gated (first run cut by the cost cap after 8 s); ${never} |`,
  );
  expect(row("d.test.ts")).toBe(
    `| d.test.ts | 0 | 0 | 0 | not gated (cost cap); ${never} |`,
  );
  expect(reportExitCode(report, true)).toBe(0);
});

test("a repository script test repeats under the script runner's time limit", async () => {
  await withFixture((root) => {
    write(root, "scripts/slow.test.ts", "export {};\n");
    const target = selectTargets({
      root,
      changed: ["scripts/slow.test.ts"],
      hasDb: false,
    }).targets.at(0);
    if (!target || target.runner !== "bun") {
      throw new TypeError("Expected Bun-only target");
    }
    expect(target.command).toEqual([
      process.execPath,
      "test",
      "--timeout",
      String(SCRIPT_TEST_TIMEOUT_MS),
      "./scripts/slow.test.ts",
    ]);
  });
});

test("the order-dependence self-test keeps fixture failures out of parent output", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      "./scripts/flake-gate.test.ts",
      "-t",
      "the real runner detects order dependence and rejects zero-test success",
    ],
    {
      cwd: path.resolve(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(status).toBe(0);
  const parentOutput = `${stdout}\n${stderr}`;
  expect(parentOutput.includes("(fail) requires preparation")).toBe(false);
  expect(parentOutput.includes("::error")).toBe(false);
  expect(
    /\/tmp\/flake-gate-[^/\s]+\/fixture\.test\.ts/u.test(parentOutput),
  ).toBe(false);
});

test("the pinned Bun accepts native rerun and shuffle flags", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "native.test.ts",
      `import {test} from "bun:test";
import {appendFileSync} from "node:fs";
test("native flag probe", () => appendFileSync("executions.txt", "x"));
`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--rerun-each",
        String(REPEATS),
        "--randomize",
        "--seed=1",
        "./native.test.ts",
      ],
      { cwd: root, stdout: "ignore", stderr: "ignore" },
    );
    expect(await child.exited).toBe(0);
    expect(await Bun.file(path.join(root, "executions.txt")).text()).toBe(
      "x".repeat(REPEATS),
    );
  });
});

test("an exhausted subprocess deadline terminates a hanging test", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "hang.test.ts",
      'import {test} from "bun:test"; test("pending", async () => await new Promise(() => {}));',
    );
    const result = await runOnce({
      target: targetFor(root, "hang.test.ts"),
      trial: shuffledTrial(1),
      timeoutMs: 50,
    });
    expect(result).toMatchObject({ type: "executed", passed: false });
    if (result.type !== "executed") {
      throw new TypeError("Expected executed Bun fixture");
    }
    expect(result.status).not.toBe(0);
  });
});

test("owning runner deadlines release sockets held by detached test descendants", async () => {
  await withFixture(async (root) => {
    write(
      root,
      "packages/runner/package.json",
      JSON.stringify({ scripts: { test: "bun test --preload ./runner.ts" } }),
    );
    write(
      root,
      "packages/runner/runner.ts",
      `const child = Bun.spawn([process.execPath, "test", "--timeout=3000", "./hang.test.ts"], { detached: true, stdout: "inherit", stderr: "inherit" });
await child.exited;
`,
    );
    write(
      root,
      "packages/runner/hang.test.ts",
      `import {afterAll,test} from "bun:test";
import {writeFileSync} from "node:fs";
const server = Bun.serve({hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture")});
writeFileSync("port.txt", String(server.port));
afterAll(() => server.stop(true));
test("pending", async () => await new Promise(() => {}));
`,
    );
    const target = selectTargets({
      root,
      changed: ["packages/runner/hang.test.ts"],
      hasDb: false,
    }).targets.at(0);
    if (!target) {
      throw new TypeError("Expected owning runner fixture");
    }
    let deadlines = 0;
    const result = await runOnce({
      target,
      trial: shuffledTrial(1),
      timeoutMs: 500,
      onDeadline: () => {
        deadlines += 1;
      },
    });
    expect(result).toMatchObject({ type: "executed", status: 124 });
    expect(deadlines).toBe(1);
    const port = Number(
      await Bun.file(path.join(root, "packages/runner/port.txt")).text(),
    );
    expect(Number.isSafeInteger(port) && port > 0).toBe(true);
    const rebound = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: () => new Response("released"),
    });
    await rebound.stop(true);
  });
});

test("the CLI reads a changed-file list larger than one environment variable from its file", async () => {
  const { CHANGED_FILES_PATH: _suppliedChanged, ...inherited } = process.env;
  await withFixture(async (root) => {
    const changed = Array.from(
      { length: 5000 },
      (_, index) =>
        `apps/web/src/features/generated/area-${String(index)}/module.ts`,
    );
    const list = path.join(root, "changed-files.json");
    await Bun.write(list, `${JSON.stringify(changed)}\n`);
    // Linux refuses a single environment string above 128 KiB.
    expect((await Bun.file(list).text()).length).toBeGreaterThan(128 * 1024);
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "flake-gate.ts"),
        "--blocking",
      ],
      {
        cwd: root,
        env: {
          ...inherited,
          // Reading the diff instead of the file would fail on this base.
          BASE_SHA: "refs/heads/missing-flake-gate-fixture-base",
          CHANGED_FILES_PATH: list,
          GITHUB_STEP_SUMMARY: path.join(root, "summary.md"),
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    expect(await child.exited).toBe(0);
    const report: unknown = await Bun.file(
      path.join(root, "flake-gate-report.json"),
    ).json();
    expect(report).toMatchObject({ results: [], errors: [] });
  });
}, 30_000);

test("above the limit the gate repeats new files, then the most changed ones, and names the rest", async () => {
  const change = fc.record({
    added: fc.boolean(),
    lines: fc.integer({ min: 0, max: 400 }),
  });
  await assertProperty(
    "above the limit the gate repeats new files, then the most changed ones, and names the rest",
    fc.property(
      fc.array(change, { maxLength: 3 * MAX_REPEATED_TEST_FILES }),
      (changes) => {
        const files = changes.map(
          (_, index) => `scripts/${String(index).padStart(2, "0")}.test.ts`,
        );
        const risk = new Map(
          changes.map(({ added, lines }, index) => [
            files[index],
            added ? 1000 + lines : lines,
          ]),
        );
        const { targets, skipped } = riskiestTargets({
          targets: files.map((file) => targetFor("/repo", file)),
          skipped: [{ file: "scripts/gone.test.ts", reason: "deleted" }],
          sizes: {
            added: new Set(files.filter((_, index) => changes[index]?.added)),
            lines: new Map(
              changes.map(({ lines }, index) => [files[index] ?? "", lines]),
            ),
          },
        });
        const kept = targets.map(({ file }) => file);
        const left = skipped.map(({ file }) => file);
        expect(kept.length).toBe(
          Math.min(files.length, MAX_REPEATED_TEST_FILES),
        );
        expect([...kept, ...left].toSorted()).toEqual(
          [...files, "scripts/gone.test.ts"].toSorted(),
        );
        const riskOf = (file: string) => risk.get(file) ?? -1;
        expect(Math.min(...kept.map(riskOf))).toBeGreaterThanOrEqual(
          Math.max(...left.map(riskOf)),
        );
      },
    ),
  );
});

test("a moved file counts by its changed lines, not as a new one", async () => {
  await withFixture(async (root) => {
    const body = Array.from({ length: 40 }, (_, line) => `line ${line};\n`);
    git(root, "init", "--quiet", "--initial-branch=main");
    write(root, "before.test.ts", body.join(""));
    write(root, "kept.test.ts", body.join(""));
    git(root, "add", ".");
    git(root, "commit", "--quiet", "--message=base");
    git(root, "switch", "--quiet", "--create=change");
    git(root, "mv", "before.test.ts", "after příklad.test.ts");
    write(root, "after příklad.test.ts", `${body.join("")}more;\n`);
    write(root, "kept.test.ts", body.slice(5).join(""));
    write(root, "new.test.ts", "one;\ntwo;\n");
    git(root, "add", ".");
    git(root, "commit", "--quiet", "--message=change");

    const { added, lines } = await readChangeSizes("main", root);
    expect([...added]).toEqual(["new.test.ts"]);
    expect(Object.fromEntries(lines)).toEqual({
      "after příklad.test.ts": 1,
      "kept.test.ts": 5,
      "new.test.ts": 2,
    });
  });
});

test("the report lists every changed test file when there are more than the gate repeats", async () => {
  await withFixture(async (root) => {
    const present = [...new Bun.Glob("*.test.ts").scanSync(import.meta.dir)]
      .toSorted()
      .slice(0, MAX_REPEATED_TEST_FILES + 1)
      .map((file) => `scripts/${file}`);
    const deleted = "scripts/no-such-file.test.ts";
    const list = path.join(root, "changed-files.json");
    await Bun.write(list, JSON.stringify([deleted, ...present]));
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, "flake-gate.ts")],
      {
        cwd: root,
        env: {
          ...process.env,
          BASE_SHA: "HEAD",
          CHANGED_FILES_PATH: list,
          // The job's clock ran out long ago, so no file gets a run.
          CI_T0: "0",
          GITHUB_STEP_SUMMARY: path.join(root, "summary.md"),
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    expect(await child.exited).toBe(0);
    const summary = await Bun.file(path.join(root, "summary.md")).text();
    const row = (file: string, reason: string) =>
      `| ${file} | 0 | 0 | 0 | ${reason}; never run twice in one process |`;
    const chosen = present.filter((file) =>
      summary.includes(row(file, "not gated (cost cap)")),
    );
    const left = present.filter((file) =>
      summary.includes(
        row(
          file,
          `not gated (repeated ${MAX_REPEATED_TEST_FILES} of ${present.length} changed test files: new ones first, then the most changed lines)`,
        ),
      ),
    );
    expect(chosen).toHaveLength(MAX_REPEATED_TEST_FILES);
    expect([...chosen, ...left].toSorted()).toEqual(present);
    expect(summary).toContain(`| ${deleted} | 0 | 0 | 0 | deleted |`);
  });
});

test("the CLI emits a JSON error report and report/blocking exit codes on an unreadable diff", async () => {
  // The CI step that repeats this file supplies its own changed-file list,
  // which the CLI prefers over the diff; drop it so the diff is read.
  const { CHANGED_FILES_PATH: _suppliedChanged, ...inherited } = process.env;
  await withFixture(async (root) => {
    for (const blocking of [false, true]) {
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "flake-gate.ts"),
          ...(blocking ? ["--blocking"] : []),
        ],
        {
          cwd: root,
          env: {
            ...inherited,
            BASE_SHA: "refs/heads/missing-flake-gate-fixture-base",
            GITHUB_STEP_SUMMARY: path.join(root, "summary.md"),
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      expect(await child.exited).toBe(blocking ? 1 : 0);
      const report: unknown = await Bun.file(
        path.join(root, "flake-gate-report.json"),
      ).json();
      expect(report).toMatchObject({
        results: [],
        errors: [expect.stringContaining("Cannot read PR diff")],
      });
      expect(await Bun.file(path.join(root, "summary.md")).text()).toContain(
        "Runner error:",
      );
    }
  });
}, 30_000);

test("the CI changed-files output round-trips a path list as one compact JSON line", () => {
  const files = ["apps/web/src/a b.test.ts", "scripts/x.test.ts"];
  const scope = computeChangedFileScope(
    {
      changedFiles: files,
      comparisonBase: "base",
      scopeUnknown: false,
      eventName: "pull_request",
      suiteDepth: "fast",
      heavyOnly: false,
      prTitle: "",
    },
    {
      ...DEFAULT_DETECTORS,
      packageChecks: () => true,
      landingBuild: () => false,
      landingDeploy: () => false,
      desktopBrowser: () => false,
    },
  );
  const lines = scopeOutputLines(scope).filter((line) =>
    line.startsWith("changed_files="),
  );
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain("\n");
  expect(JSON.parse(lines[0]?.replace(/^changed_files=/u, "") ?? "")).toEqual(
    files,
  );
});

test("a failed file annotation cannot inject workflow commands through its name", () => {
  const annotation = failureAnnotation({
    file: "apps/web/a\n::warning::injected.test.ts",
    failedIterations: [2],
    failedTrials: [{ iteration: 2, kind: "late-react-work", seed: 41 }],
  });
  expect(annotation.split("\n")).toHaveLength(1);
  expect(annotation).toContain("2 (a run with React's work late, seed 41)");
  expect(annotation).not.toContain("\n::warning::");
});

test("a failing gate names each failing test with its first assertion line", async () => {
  let trial = 0;
  const report = await executeGate({
    targets: [
      targetFor("/fixture", "a.test.ts"),
      targetFor("/fixture", "b.test.ts"),
    ],
    skipped: [],
    run: async ({ target }) => {
      trial += 1;
      if (target.file.endsWith("b.test.ts")) {
        return {
          type: "executed",
          passed: false,
          status: 134,
          ranTests: false,
          failedTests: [],
          failureDetails: [],
        };
      }
      return {
        type: "executed",
        passed: false,
        status: 1,
        ranTests: true,
        failedTests: ["math > adds"],
        failureDetails: [
          {
            name: "math > adds",
            detail:
              trial === 1 ? "Expected: 2 Received: 3" : "later trial line",
          },
        ],
      };
    },
  });
  const markdown = renderReport(report);
  expect(markdown).toContain("math > adds: Expected: 2 Received: 3");
  expect(markdown).not.toContain("later trial line");
  expect(markdown).toContain(
    "a trial failed with exit status 134 and named no test",
  );
});

test("a failing trial that names tests without details still names them", async () => {
  const report = await executeGate({
    targets: [targetFor("/fixture", "a.test.ts")],
    skipped: [],
    run: async () => ({
      type: "executed",
      passed: false,
      status: 1,
      ranTests: true,
      failedTests: ["math > adds"],
    }),
  });
  const markdown = renderReport(report);
  expect(markdown).toContain("math > adds: no error block printed");
  expect(markdown).not.toContain("named no test");
});

const REPOSITORY = path.resolve(import.meta.dir, "..");

test("a test that reads an effect's record without waiting fails when React's work runs late", async () => {
  // Inside the package, so that the fixtures resolve its React.
  const cache = path.join(REPOSITORY, "packages/property-testing/.cache");
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(path.join(cache, "flake-gate-"));
  // The page shows "ready" before its effect has recorded anything.
  const source = (read: string) => `import { expect, test } from "bun:test";
import { registerDomEnvironment } from "../../src/dom-environment";
registerDomEnvironment();
const { createElement, useEffect } = await import("react");
const { createRoot } = await import("react-dom/client");
const turn = async () => await new Promise((resolve) => { setTimeout(resolve, 0); });
test("records", async () => {
  const seen: string[] = [];
  const Page = () => {
    useEffect(() => { seen.push("ready"); }, []);
    return createElement("p", null, "ready");
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  root.render(createElement(Page));
  while (container.textContent !== "ready") { await turn(); }
  ${read}
  expect(seen).toEqual(["ready"]);
  root.unmount();
});
`;
  try {
    writeFileSync(path.join(directory, "early.dom.test.ts"), source(""));
    writeFileSync(
      path.join(directory, "waiting.dom.test.ts"),
      source("while (seen.length === 0) { await turn(); }"),
    );
    const late = async (file: string) =>
      await runOnce({
        target: targetFor(directory, file),
        trial: { kind: "late-react-work", seed: 1 },
        timeoutMs: 20_000,
      });
    expect(await late("early.dom.test.ts")).toMatchObject({
      passed: false,
      failedTests: ["records"],
    });
    expect(await late("waiting.dom.test.ts")).toMatchObject({ passed: true });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("load runs in one trial of each file, and only where the gate may use the machine", () => {
  const files = ["a.test.ts", "b.dom.test.tsx"];
  for (const file of files) {
    const busy = (hasLoad: boolean) =>
      trialKinds({ file, runner: "bun" }, { hasLoad }).filter(
        (kind) => kind === "under-load",
      );
    expect(busy(false)).toEqual([]);
    expect(busy(true)).toHaveLength(1);
    expect(trialKinds({ file, runner: "bun" }, { hasLoad: true })).toHaveLength(
      REPEATS,
    );
  }
});

test("a run that fails without naming a test does not count as a pass of the others", async () => {
  let trial = 0;
  const report = await executeGate({
    targets: [targetFor("/fixture", "a.test.ts")],
    skipped: [],
    reportFailureOutput: () => undefined,
    run: async () => {
      trial += 1;
      return await Promise.resolve({
        type: "executed",
        passed: false,
        status: 1,
        ranTests: true,
        failedTests: trial === 2 ? [] : ["always"],
      });
    },
  });
  const [result] = report.results;
  expect(result?.failures).toBe(REPEATS);
  expect(result?.judgedRuns).toBe(REPEATS - 1);
  expect(result?.failedTests).toEqual({ always: REPEATS - 1 });
});

const HELPER = "scripts/testing/clock.ts";

test.each([
  {
    name: "a time limit in a file the change touches fails",
    onlyRanOutOfTime: true,
    reachedBy: undefined,
    exitCode: 1,
  },
  {
    name: "a time limit in a file reached through a helper is reported",
    onlyRanOutOfTime: true,
    reachedBy: HELPER,
    exitCode: 0,
  },
  {
    name: "a time limit in a file reached through a helper fails once enforced",
    onlyRanOutOfTime: true,
    reachedBy: HELPER,
    isEnforced: true,
    exitCode: 1,
  },
  {
    name: "a wrong value in a file reached through a helper fails",
    onlyRanOutOfTime: false,
    reachedBy: HELPER,
    exitCode: 1,
  },
])(
  "under load $name",
  async ({ onlyRanOutOfTime, reachedBy, isEnforced = false, exitCode }) => {
    const report = await executeGate({
      targets: [{ ...targetFor("/fixture", "a.test.ts"), reachedBy }],
      skipped: [],
      hasLoad: true,
      enforcesLimitUnderLoad: () => isEnforced,
      reportFailureOutput: () => undefined,
      run: async ({ trial: { kind } }) => {
        const passed = kind !== "under-load";
        return await Promise.resolve({
          type: "executed",
          passed,
          status: passed ? 0 : 1,
          ranTests: true,
          failedTests: passed ? [] : ["waits"],
          onlyRanOutOfTime: !passed && onlyRanOutOfTime,
        });
      },
    });
    expect(reportExitCode(report, true)).toBe(exitCode);
    // The history compares the two numbers: a run that is only reported is
    // neither a failure nor a pass there.
    const [result] = report.results;
    expect(result?.runs).toBe(REPEATS);
    expect(result?.judgedRuns).toBe(exitCode === 1 ? REPEATS : REPEATS - 1);
    expect(result?.failedTests).toEqual(exitCode === 1 ? { waits: 1 } : {});
    expect(renderReport(report)).toContain(
      exitCode === 1
        ? "was a run on a busy machine, seed"
        : "reported only: out of time under load",
    );
  },
);

test("the probe of the limits under load needs many files that keep theirs, and none that does not", async () => {
  const probeOf = async (files: number, slow: string | null) =>
    await probeLimitsUnderLoad({
      targets: Array.from({ length: files }, (_, index) =>
        targetFor("/fixture", `${index}.test.ts`),
      ),
      seed: 1,
      run: async ({ target, trial }) => {
        expect(trial.kind).toBe("under-load");
        const isSlow = target.file === slow;
        return await Promise.resolve({
          type: "executed",
          passed: !isSlow,
          status: Number(isSlow),
          ranTests: true,
          failedTests: isSlow ? ["waits"] : [],
          onlyRanOutOfTime: isSlow,
        });
      },
    });
  expect(limitProbePasses(await probeOf(100, null))).toBe(true);
  const slow = await probeOf(100, "7.test.ts");
  expect(slow.outOfTime).toEqual([{ file: "7.test.ts", tests: ["waits"] }]);
  expect(limitProbePasses(slow)).toBe(false);
  expect(limitProbePasses(await probeOf(1, null))).toBe(false);
});

test("only the runner's own result makes a failure a time limit", async () => {
  const slowTest = (name: string) =>
    `test("${name}", async () => { await new Promise(() => {}); }, 10);`;
  const slow = slowTest("waits");
  await withFixture(async (root) => {
    const outcomeOf = async (...tests: readonly string[]) => {
      write(
        root,
        "fixture.test.ts",
        ['import { expect, test } from "bun:test";', ...tests, ""].join("\n"),
      );
      return await runOnce({
        target: targetFor(root),
        trial: shuffledTrial(1),
        timeoutMs: 10_000,
      });
    };
    expect(await outcomeOf(slow)).toMatchObject({
      passed: false,
      onlyRanOutOfTime: true,
    });
    // The words of a time limit in another failure.
    expect(
      await outcomeOf(
        'test("says so", () => { throw new TypeError("this test timed out after 50ms."); });',
      ),
    ).toMatchObject({ passed: false, onlyRanOutOfTime: false });
    // Two failures under one name.
    expect(
      await outcomeOf(slow, 'test("waits", () => { expect(1).toBe(2); });'),
    ).toMatchObject({
      passed: false,
      onlyRanOutOfTime: false,
      failedTests: ["waits"],
    });
    const slowTests = (count: number) =>
      Array.from({ length: count }, (_, index) => slowTest(`waits ${index}`));
    // Results that were cut off are still counted.
    expect(
      await outcomeOf(
        ...slowTests(2),
        'import { afterAll } from "bun:test"; afterAll(() => { console.error("noise ".repeat(12_000)); });',
      ),
    ).toMatchObject({ passed: false, onlyRanOutOfTime: true });
    // A printed result is a failure that the runner did not report.
    expect(
      await outcomeOf(
        slow,
        'test("prints", () => { console.error("(fail) printed [1.00ms]"); });',
      ),
    ).toMatchObject({ passed: false, onlyRanOutOfTime: false });
    // Beyond what is recorded the list is incomplete.
    expect(await outcomeOf(...slowTests(RECORDED_TESTS))).toMatchObject({
      onlyRanOutOfTime: true,
    });
    expect(await outcomeOf(...slowTests(RECORDED_TESTS + 1))).toMatchObject({
      onlyRanOutOfTime: false,
    });
  });
});

const git = (root: string, ...args: readonly string[]) => {
  const child = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
};

test("a file a helper brought in fails only when the helper of the merge base lets it pass", async () => {
  await withFixture(async (root) => {
    const helper = "scripts/testing/limit.ts";
    const uses = (assertion: string) =>
      `import { expect, test } from "bun:test";\nimport { limit } from "./testing/limit";\ntest("holds", () => { ${assertion} });\n`;
    git(root, "init", "--quiet", "--initial-branch=main");
    write(root, helper, "export const limit = 1;\n");
    write(root, "scripts/broken.test.ts", uses("expect(limit).toBe(1);"));
    write(root, "scripts/flaky.test.ts", uses("expect(limit).toBe(9);"));
    git(root, "add", ".");
    git(root, "commit", "--quiet", "--message=base");
    git(root, "switch", "--quiet", "--create=change");
    write(root, helper, "export const limit = 2;\n");
    git(root, "commit", "--quiet", "--all", "--message=change");

    const targets = ["scripts/broken.test.ts", "scripts/flaky.test.ts"].map(
      (file) => ({ ...targetFor(root, file), reachedBy: helper }),
    );
    const gate = {
      targets,
      skipped: [],
      reportFailureOutput: () => undefined,
      withBaseHelpers: baseHelpers({
        repository: root,
        base: "main",
        helpers: [helper],
      }),
    };
    const report = await executeGate(gate);
    const [broken, flaky] = report.results;
    expect(broken?.failures).toBe(REPEATS);
    expect(flaky?.failures).toBe(0);
    expect(flaky?.notBrought).toHaveLength(REPEATS);
    // Still counted for the history of unreliable tests.
    expect(flaky?.failedTests).toEqual({ holds: REPEATS });
    expect(renderReport(report)).toContain(
      "`scripts/flaky.test.ts` › holds failed in",
    );
    // The change is back in place.
    expect(await Bun.file(path.join(root, helper)).text()).toBe(
      "export const limit = 2;\n",
    );
    // A test the change touches has no such excuse.
    const touched = await executeGate({
      ...gate,
      targets: [targetFor(root, "scripts/flaky.test.ts")],
    });
    expect(reportExitCode(touched, true)).toBe(1);
  });
});

// More than the kept end of the output.
const NOISE = 'console.error("noise ".repeat(12_000));';

const failingTests = (count: number, body = "") =>
  Array.from(
    { length: count },
    (_, index) => `test("old ${index}", () => { ${body} expect(1).toBe(2); });`,
  ).join("\n");

test.each([
  {
    name: "a new failure whose result was cut off counts",
    // Each old failure cuts off the results before it.
    tests: `${failingTests(10, NOISE)}\ntest("new", () => { expect(value).toBe("base"); });`,
    base: "",
    isExcused: false,
  },
  {
    name: "an old failure whose result was cut off on the base does not count",
    tests: failingTests(2),
    base: `import { afterAll } from "bun:test"; afterAll(() => { ${NOISE} });`,
    isExcused: true,
  },
  {
    name: "as many old failures as are recorded do not count",
    tests: failingTests(RECORDED_TESTS),
    base: "",
    isExcused: true,
  },
  {
    name: "one old failure more than that counts, since the list is incomplete",
    tests: failingTests(RECORDED_TESTS + 1),
    base: "",
    isExcused: false,
  },
  {
    name: "a new failure after as many old ones as are recorded counts",
    tests: `${failingTests(RECORDED_TESTS)}\ntest("new", () => { expect(value).toBe("base"); });`,
    base: "",
    isExcused: false,
  },
  {
    name: "a result that a test printed on the base excuses no failure",
    tests: `${failingTests(1)}\ntest("new", () => { expect(value).toBe("base"); });`,
    base: 'console.error("(fail) new [1.00ms]");',
    isExcused: false,
  },
  {
    name: "a result that a test prints does not excuse its file",
    tests: `${failingTests(1)}\ntest("prints", () => { console.error("(fail) printed [1.00ms]"); });`,
    base: "",
    isExcused: false,
  },
])(
  "compared with the merge base, $name",
  async ({ tests, base, isExcused }) => {
    await withFixture(async (root) => {
      const helper = "scripts/testing/value.ts";
      const file = "scripts/uses.test.ts";
      git(root, "init", "--quiet", "--initial-branch=main");
      write(root, helper, `${base}\nexport const value = "base";\n`);
      write(
        root,
        file,
        `import { expect, test } from "bun:test";\nimport { value } from "./testing/value";\ntest("loads", () => { expect(value).toBeString(); });\n${tests}\n`,
      );
      git(root, "add", ".");
      git(root, "commit", "--quiet", "--message=base");
      git(root, "switch", "--quiet", "--create=change");
      write(root, helper, 'export const value = "change";\n');
      git(root, "commit", "--quiet", "--all", "--message=change");
      const { results } = await executeGate({
        targets: [{ ...targetFor(root, file), reachedBy: helper }],
        skipped: [],
        reportFailureOutput: () => undefined,
        withBaseHelpers: baseHelpers({
          repository: root,
          base: "main",
          helpers: [helper],
        }),
      });
      expect(results.at(0)?.failures).toBe(isExcused ? 0 : REPEATS);
    });
  },
);

test("the comparison puts back what the change deleted, and a run that cannot load is no excuse", async () => {
  await withFixture(async (root) => {
    const helper = "scripts/testing/limit.ts";
    const deleted = "scripts/testing/base-limit.ts";
    git(root, "init", "--quiet", "--initial-branch=main");
    write(root, deleted, "export const base = 1;\n");
    write(
      root,
      helper,
      'import { base } from "./base-limit";\nexport const limit = base;\n',
    );
    write(
      root,
      "scripts/uses.test.ts",
      'import { expect, test } from "bun:test";\nimport { limit } from "./testing/limit";\ntest("holds", () => { expect(limit).toBe(1); });\n',
    );
    git(root, "add", ".");
    git(root, "commit", "--quiet", "--message=base");
    git(root, "switch", "--quiet", "--create=change");
    rmSync(path.join(root, deleted));
    write(root, helper, "export const limit = 2;\n");
    git(root, "commit", "--quiet", "--all", "--message=change");
    const failuresWith = async (helpers: readonly string[]) => {
      const { results } = await executeGate({
        targets: [
          { ...targetFor(root, "scripts/uses.test.ts"), reachedBy: helper },
        ],
        skipped: [],
        reportFailureOutput: () => undefined,
        withBaseHelpers: baseHelpers({
          repository: root,
          base: "main",
          helpers,
        }),
      });
      return results.at(0)?.failures;
    };
    expect(await failuresWith([helper, deleted])).toBe(REPEATS);
    expect(existsSync(path.join(root, deleted))).toBe(false);
    // Without the deleted module the helper of the merge base does not load.
    expect(await failuresWith([helper])).toBe(REPEATS);
  });
});

test("a comparison that throws is named, and the other files go on", async () => {
  const report = await executeGate({
    targets: ["a.test.ts", "b.test.ts"].map((file) => ({
      ...targetFor("/fixture", file),
      reachedBy: HELPER,
    })),
    skipped: [],
    reportFailureOutput: () => undefined,
    withBaseHelpers: async () =>
      await Promise.reject(new TypeError("no merge base")),
    run: async ({ target }) => {
      const passed = target.file === "b.test.ts";
      return await Promise.resolve({
        type: "executed",
        passed,
        status: Number(!passed),
        ranTests: true,
        failedTests: passed ? [] : ["holds"],
      });
    },
  });
  expect(report.results.map(({ file, runs }) => [file, runs])).toEqual([
    ["a.test.ts", REPEATS],
    ["b.test.ts", REPEATS],
  ]);
  expect(report.errors).toEqual([]);
  expect(renderReport(report)).toContain("not compared with the merge base: ");
});

test("the seeds of a run follow from its commit", () => {
  const commit = "0b487b868198be45d53b40de847615baad32ed53";
  expect(firstSeedOf(commit)).toBe(0x0_b4_87_b8);
  expect(() => firstSeedOf("HEAD")).toThrow("Not a commit");
});

test("a changed helper brings in the unchanged tests that import it, also through another helper", async () => {
  await withFixture((root) => {
    write(root, "scripts/testing/clock.ts", "export const now = 1;\n");
    write(root, "scripts/testing/room.ts", 'export { now } from "./clock";\n');
    write(root, "scripts/direct.test.ts", 'import "./testing/clock";\n');
    write(root, "scripts/through.test.ts", 'import "./testing/room";\n');
    write(root, "scripts/changed.test.ts", 'import "./testing/clock";\n');
    write(root, "scripts/mentions.test.ts", 'export const name = "clock";\n');
    for (const args of [
      ["init", "--quiet"],
      ["add", "."],
    ]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0);
    }
    const reached = (room: number, changed: readonly string[]) =>
      reachedTargets({ root, changed, hasDb: false, room, seed: 7 });
    const changed = ["scripts/testing/clock.ts", "scripts/changed.test.ts"];
    const all = reached(10, changed);
    expect(
      Object.fromEntries(
        all.targets.map(({ file, reachedBy }) => [file, reachedBy]),
      ),
    ).toEqual({
      "scripts/direct.test.ts": "scripts/testing/clock.ts",
      "scripts/through.test.ts": "scripts/testing/clock.ts",
    });
    expect(all.skipped).toEqual([]);
    const importers = ["scripts/direct.test.ts", "scripts/through.test.ts"];
    for (const room of [0, 1]) {
      const { targets, skipped } = reached(room, changed);
      expect(targets).toHaveLength(room);
      // Every importer is either repeated or named with the reason.
      expect(
        [...targets, ...skipped].map(({ file }) => file).toSorted(),
      ).toEqual(importers);
      for (const { reason } of skipped) {
        expect(reason).toBe(
          `not gated (no place left: repeated ${room} of the 2 unchanged test files that import a changed helper; this one imports scripts/testing/clock.ts)`,
        );
      }
    }
    // Product code is not a test helper.
    expect(reached(10, ["scripts/changed.test.ts"]).targets).toEqual([]);
  });
});

test("a file a helper brought in that cannot be repeated keeps its own reason and takes no place", async () => {
  await withFixture((root) => {
    write(root, "scripts/testing/clock.ts", "export const now = 1;\n");
    write(root, "scripts/a.test.ts", 'import "./testing/clock";\n');
    write(root, "scripts/b.db.test.ts", 'import "./testing/clock";\n');
    git(root, "init", "--quiet");
    git(root, "add", ".");
    for (const seed of [1, 2, 3, 4]) {
      const { targets, skipped } = reachedTargets({
        root,
        changed: ["scripts/testing/clock.ts"],
        hasDb: false,
        room: 2,
        seed,
      });
      expect(targets.map(({ file }) => file)).toEqual(["scripts/a.test.ts"]);
      expect(skipped).toEqual([
        { file: "scripts/b.db.test.ts", reason: "not gated (needs DB)" },
      ]);
    }
  });
});

test("a changed index module brings in its importers, however they name it", async () => {
  await withFixture((root) => {
    const index = "packages/testing/src/index.ts";
    write(root, index, "export const now = 1;\n");
    write(root, "packages/testing/src/other.ts", "export const other = 1;\n");
    const importers = {
      "packages/testing/src/beside.test.ts": 'import "./index";\n',
      "packages/testing/src/extension.test.ts": 'import "./index.ts";\n',
      "packages/testing/src/dot.test.ts": 'import { now } from ".";\n',
      "packages/testing/src/deep/dots.test.ts": 'import "..";\n',
      "packages/testing/tests/directory.test.ts": 'import "../src";\n',
      "packages/testing/tests/late.test.ts":
        'const { now } = await import(\n  "../src/index"\n);\n',
    };
    for (const [file, source] of Object.entries(importers)) {
      write(root, file, source);
    }
    write(root, "packages/testing/src/no.test.ts", 'import "./other";\n');
    git(root, "init", "--quiet");
    git(root, "add", ".");
    expect(
      [...testsReachedByHelpers({ root, changed: [index] }).keys()].toSorted(),
    ).toEqual(Object.keys(importers).toSorted());
  });
});

test("the gate spends its cap, or only what the job has left before its deadline", () => {
  const now = 1_800_000_000_000;
  // The clock a window ago plus `left` leaves exactly `left` before the deadline.
  const clockLeaving = (left: number) =>
    String(now - JOB_REPEAT_WINDOW_MS + left);
  expect(gateBudgetMs(undefined, now)).toBe(BUDGET_MS);
  expect(gateBudgetMs("", now)).toBe(BUDGET_MS);
  expect(gateBudgetMs(String(now), now)).toBe(BUDGET_MS);
  expect(gateBudgetMs(clockLeaving(90_000), now)).toBe(90_000);
  expect(gateBudgetMs(clockLeaving(-1), now)).toBe(0);
  expect(() => gateBudgetMs("soon", now)).toThrow("not an epoch millisecond");
});

test("a report shows the budget its run had", () => {
  const report: Report = {
    cleanup: {
      type: "best-effort",
      platform: "darwin",
      note: "cleanup: best-effort",
    },
    results: [],
    skipped: [],
    errors: [],
    elapsedMs: 60_000,
    budgetMs: 90_000,
  };
  expect(renderReport(report)).toContain("Budget: 1.50 test-minutes");
});
