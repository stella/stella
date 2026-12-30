import { expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";

import { listApiTestPaths } from "../apps/api/scripts/api-test-plan";
import {
  parseApiTestShard,
  partitionTestFiles,
} from "../apps/api/scripts/test-file-shards";
import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { allApiTests } from "./api-test-impact";
import {
  API_TEST_SHARD_IDS,
  FULL_TEST_JOB_SHARDS,
  fullTestPlan,
} from "./api-test-shard-plan";
import { planCiApiTests } from "./ci-api-test-plan";
import { contextFromNested, evaluate } from "./github-expression";
import {
  apiShardValue,
  apiTearModels,
  assertApiModelsExecuted,
  assertApiShardExecuted,
  shardFilters,
  shardPackages,
  taskWarnings,
  TEST_JOB_SHARDS,
  TEST_SHARD_IDS,
  TEST_SHARD_PACKAGES,
  workspacePackages,
} from "./test-shards.ts";
import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const workflow = Bun.YAML.parse(
  readFileSync(
    path.join(import.meta.dirname, "../.github/workflows/ci.yml"),
    "utf-8",
  ),
);
const ciTestsSteps = workflowJobSteps(workflow, "ci-tests");

const packages = workspacePackages();
const testedPackages = packages
  .filter(({ hasTestScript }) => hasTestScript)
  .map(({ name }) => name);
const packageNames = packages.map(({ name }) => name);

test("exactly one shard is the complement", () => {
  const complements = TEST_SHARD_IDS.filter(
    (shard) => TEST_SHARD_PACKAGES[shard] === null,
  );
  expect(complements).toHaveLength(1);
});

test("every named shard package is a workspace package that has tests", () => {
  for (const shard of TEST_SHARD_IDS) {
    for (const name of TEST_SHARD_PACKAGES[shard] ?? []) {
      expect(testedPackages).toContain(name);
    }
  }
});

test("the shard families partition every package that has a test script", () => {
  const seen = new Map<string, string>();
  for (const shard of TEST_SHARD_IDS.filter(
    (id) => apiShardValue(id) === "" || apiShardValue(id).startsWith("1/"),
  )) {
    for (const name of shardPackages({ packageNames, shard })) {
      const owner = seen.get(name);
      if (owner !== undefined) {
        throw new Error(`${name} is owned by both ${owner} and ${shard}`);
      }
      seen.set(name, shard);
    }
  }
  expect([...seen.keys()].toSorted()).toEqual(packageNames.toSorted());
});

test("a shard's filters exclude every package it does not own", () => {
  for (const shard of TEST_SHARD_IDS) {
    const owned = new Set(shardPackages({ packageNames, shard }));
    const excluded = new Set(
      shardFilters({ packageNames, shard }).map((filter) =>
        filter.replace("--filter=!", ""),
      ),
    );
    for (const name of testedPackages) {
      expect(owned.has(name)).toBe(!excluded.has(name));
    }
  }
});

// The workflow matrix is the other half of the shard map: a shard the matrix
// omits runs nowhere, and its packages would leave CI silently.
test("the ci-tests matrix runs exactly the declared jobs", () => {
  expect(workflow).toMatchObject({
    jobs: {
      "ci-tests": {
        strategy: {
          matrix: `\${{ fromJSON(needs.ci-plan.outputs.ci_tests_matrix) }}`,
        },
      },
    },
  });
  const plan = planCiApiTests({
    event: "merge_group",
    scopeUnknown: false,
    testJobs: FULL_TEST_JOB_SHARDS,
    select: allApiTests,
  });
  expect(plan.type).toBe("run");
  if (plan.type !== "run") {
    throw new TypeError("Expected full API test plan to run");
  }
  const declared = [...plan.matrix.shard];
  expect(Object.keys(TEST_JOB_SHARDS)).toEqual(declared);
  expect(declared).toEqual(FULL_TEST_JOB_SHARDS);
});

test("job shards run every suite exactly once and preserve the package partition", () => {
  const suites = Object.values(TEST_JOB_SHARDS).flat();
  expect(suites.toSorted()).toEqual([...TEST_SHARD_IDS].toSorted());
  const nonApi = [...TEST_JOB_SHARDS.rest, ...TEST_JOB_SHARDS.web].flatMap(
    (shard) => shardPackages({ packageNames, shard }),
  );
  expect(new Set(nonApi).size).toBe(nonApi.length);
  expect(nonApi.toSorted()).toEqual(
    packageNames.filter((name) => name !== "@stll/api").toSorted(),
  );
});

test("shard steps report a verdict after an earlier failure", () => {
  for (const name of [
    "Test API or rest",
    "Install the docs MCP server",
    "Test .claude/mcp",
  ]) {
    const step = workflowStepByName(ciTestsSteps, name);
    expect(step["if"]).toContain("!cancelled()");
    expect(step["if"]).toContain(
      "needs.ci-plan.outputs.package_checks_required == 'true'",
    );
  }
  expect(
    workflowStepByName(ciTestsSteps, "Test API or rest")["env"],
  ).toMatchObject({
    SHARD: `\${{ matrix.shard }}`,
  });
});

test("exactly one shard runs the .claude/mcp suite", () => {
  const invocations = ciTestsSteps.flatMap((step) =>
    typeof step["run"] === "string"
      ? [...step["run"].matchAll(/bun --cwd \.claude\/mcp test/gu)]
      : [],
  );
  expect(invocations).toHaveLength(1);
  const step = workflowStepByName(ciTestsSteps, "Test .claude/mcp");
  expect(step["run"]).toContain("bun --cwd .claude/mcp test");
  const install = workflowStepByName(
    ciTestsSteps,
    "Install the docs MCP server",
  );
  expect(install["run"]).toContain("bun run setup:mcp");
  expect(ciTestsSteps.indexOf(install)).toBeLessThan(
    ciTestsSteps.indexOf(step),
  );
  expect(install["id"]).toBe("docs_mcp");
  expect(step["if"]).toContain("steps.docs_mcp.outcome == 'success'");
  expect(step["if"]).toContain("matrix.shard == 'rest'");
  const gate = /matrix\.shard == '(?<shard>[a-z-]+)'/u.exec(
    typeof install["if"] === "string" ? install["if"] : "",
  )?.groups?.["shard"];
  if (gate === undefined) {
    throw new Error("the .claude/mcp step is not gated on a shard");
  }
  const shardIds = Object.keys(TEST_JOB_SHARDS);
  expect(shardIds).toContain(gate);
});

test("API sub-shards cover every discovered file exactly once, including new files", () => {
  const files = listApiTestPaths(
    path.resolve(import.meta.dirname, "../apps/api"),
  );
  const newFile = "src/new-shard-census.test.ts";
  expect(files).not.toContain(newFile);
  const input = [...files, newFile];
  const selected = fullTestPlan().matrix.shard.flatMap((job) => {
    const id = API_TEST_SHARD_IDS.find((shard) => shard === job);
    if (id === undefined) {
      return [];
    }
    const shard = parseApiTestShard(apiShardValue(id));
    return shard === null
      ? []
      : (partitionTestFiles({
          files: input,
          durations: {},
          count: shard.count,
        }).at(shard.index - 1) ?? []);
  });
  expect(selected.toSorted()).toEqual(input.toSorted());
  expect(new Set(selected).size).toBe(input.length);
});

const FULL_API_SUITE_EXEMPTIONS = {
  ".github/workflows/api-test-memory.yml/measure/Measure every test in this shard":
    "The memory profiler uses a dedicated numeric matrix to measure every API file serially.",
  ".github/workflows/api-test-memory.yml/measure-outdated/Measure outdated files":
    "The memory profiler measures the selected API files serially in one job.",
} as const;

const WorkflowCensusSchema = v.object({
  jobs: v.record(
    v.string(),
    v.object({
      steps: v.optional(
        v.array(
          v.object({
            env: v.optional(v.record(v.string(), v.unknown()), {}),
            name: v.optional(v.string()),
            run: v.optional(v.string()),
          }),
        ),
        [],
      ),
    }),
  ),
});

test("every workflow running the full API suite uses the shared shard plan or has a reason", () => {
  const workflowsDirectory = path.resolve(
    import.meta.dirname,
    "../.github/workflows",
  );
  const unshared: string[] = [];
  for (const filename of readdirSync(workflowsDirectory)
    .filter((name) => name.endsWith(".yml"))
    .toSorted(compareCodeUnit)) {
    const workflowSource = readFileSync(
      path.join(workflowsDirectory, filename),
      "utf-8",
    );
    const parsed = v.parse(
      WorkflowCensusSchema,
      Bun.YAML.parse(workflowSource),
    );
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      for (const step of job.steps) {
        if (typeof step.run !== "string" || typeof step.name !== "string") {
          continue;
        }
        const runsFullApiSuite =
          (/bun run test --(?:\s|$)/u.test(step.run) &&
            step.env["SHARD"] !== "web") ||
          /bun --filter[= ]@stll\/api test --(?:\s|$)/u.test(step.run);
        if (!runsFullApiSuite) {
          continue;
        }
        const shared =
          step.run.includes("scripts/test-shards.ts --api-shard") &&
          workflowSource.includes("scripts/api-test-shard-plan.ts");
        if (!shared) {
          unshared.push(
            `.github/workflows/${filename}/${jobName}/${step.name}`,
          );
        }
      }
    }
  }
  expect(unshared.toSorted()).toEqual(
    Object.keys(FULL_API_SUITE_EXEMPTIONS).toSorted(),
  );
  for (const reason of Object.values(FULL_API_SUITE_EXEMPTIONS)) {
    expect(reason.length).toBeGreaterThan(0);
  }
});

test("an in-scope API leg rejects help, empty or another shard's output", () => {
  const taskIds = ["@stll/api#test"];
  for (const output of [
    "",
    "Usage: bun run [flags] <script>",
    "API test shard 1/12: 0/10 files",
    "API test shard 2/12: 5/10 files",
  ]) {
    expect(() =>
      assertApiShardExecuted({ shard: "api-1", taskIds, output }),
    ).toThrow("ran no API test files");
  }
  assertApiShardExecuted({
    shard: "api-1",
    taskIds,
    output: "@stll/api:test: API test shard 1/12: 5/10 files",
  });
  assertApiShardExecuted({ shard: "api-1", taskIds: [], output: "" });
  assertApiShardExecuted({ shard: "rest", taskIds, output: "" });
});

/** A log in which each of `models` ran and passed. */
const modelLog = (models: readonly string[]) =>
  models
    .map(
      (file) =>
        `@stll/api:test:tear: PASS test some-model (${file}) — 100/100 passed, 0 failed (1600 steps)`,
    )
    .join("\n");

test("the first API shard expects every tracked Tear model", () => {
  const tracked = trackedPaths(path.join(import.meta.dirname, "../apps/api"), {
    pathspecs: ["*.tear.ts", "*.tear.tsx", "*.system.ts"],
  });
  expect(tracked.length).toBeGreaterThan(1);
  expect(apiTearModels().toSorted()).toEqual(tracked.toSorted());
});

test("the first API shard shows that every Tear model ran", () => {
  const taskIds = ["@stll/api#test"];
  const models = apiTearModels();
  const verify = (
    output: string,
    shard: "api-1" | "api-2" | "rest" = "api-1",
  ) => assertApiModelsExecuted({ shard, taskIds, output, models });

  verify(modelLog(models));
  for (const omitted of models) {
    expect(() =>
      verify(modelLog(models.filter((model) => model !== omitted))),
    ).toThrow(omitted);
  }
  for (const output of [
    "@stll/api:test:tear: Another job runs the API Tear models.",
    modelLog(models).replaceAll("100/100", "0/0"),
    modelLog(models).replaceAll("100/100", "99/100"),
    modelLog(models).replaceAll("@stll/api:", "@stll/web:"),
  ]) {
    expect(() => verify(output)).toThrow("did not run every API Tear model");
  }
  expect(() =>
    assertApiModelsExecuted({
      shard: "api-1",
      taskIds,
      output: "",
      models: [],
    }),
  ).toThrow("none was found");

  verify("", "api-2");
  verify("", "rest");
  assertApiModelsExecuted({ shard: "api-1", taskIds: [], output: "", models });
});

test("the shard check fails a job whose log lacks the Tear models", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "shard-output-"));
  const verify = (output: string, mode = "") => {
    const plan = path.join(directory, "plan.json");
    const log = path.join(directory, "output.log");
    writeFileSync(
      plan,
      JSON.stringify({ tasks: [{ taskId: "@stll/api#test" }] }),
    );
    writeFileSync(log, output);
    return Bun.spawnSync(
      [
        process.execPath,
        path.join(import.meta.dirname, "test-shards.ts"),
        "--verify-output",
        "api-1",
        plan,
        log,
      ],
      {
        env: {
          ...process.env,
          API_TEAR_MODELS: mode,
          API_TEST_SHARD_COUNT: "12",
        },
        stderr: "pipe",
      },
    );
  };
  try {
    const tests = "@stll/api:test: API test shard 1/12: 5/10 files";
    expect(verify(tests, "other-shard").exitCode).toBe(0);
    expect(verify("", "other-shard").exitCode).not.toBe(0);
    const refused = verify(tests);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr.toString()).toContain(
      "did not run every API Tear model",
    );
    expect(verify(`${modelLog(apiTearModels())}\n${tests}`).exitCode).toBe(0);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("only queue plans with API shards hand all models to the lib job", () => {
  const jobs = v.parse(
    v.object({
      jobs: v.record(
        v.string(),
        v.looseObject({
          outputs: v.optional(v.record(v.string(), v.string()), {}),
        }),
      ),
    }),
    workflow,
  ).jobs;
  const owner = jobs["ci-plan"]?.outputs["api_tear_in_lib"] ?? "";
  const matrix = v.parse(
    v.object({ matrix: v.object({ shard: v.array(v.string()) }) }),
    jobs["code-quality-api"]?.["strategy"],
  );
  expect(matrix.matrix.shard.filter((job) => job === "lib")).toHaveLength(1);
  const host = workflowJobSteps(workflow, "code-quality-api");
  const run = workflowStepByName(host, "Test API Tear models");
  const quarantine = workflowStepByName(
    host,
    "Configure flaky-test quarantine",
  );
  const verify = workflowStepByName(
    workflowJobSteps(workflow, "ci-result"),
    "Require API Tear models",
  );
  const env = v.parse(
    v.record(v.string(), v.string()),
    workflowStepByName(ciTestsSteps, "Test API or rest")["env"],
  );
  for (const event of [
    "pull_request",
    "merge_group",
    "push",
    "workflow_dispatch",
  ]) {
    for (const shards of ["", "0", "1", "12"]) {
      const delegated = event === "merge_group" && Number(shards) > 0;
      const value = evaluate(
        owner,
        contextFromNested({
          github: { event_name: event },
          steps: {
            "api-tests": {
              outputs: { ci_tests_required: "true", api_test_shards: shards },
            },
            "changed-files": { outputs: { package_checks_required: "true" } },
          },
        }),
      );
      expect(value).toBe(String(delegated));
      for (const shard of ["api-1", "api-2", "lib", "rest", "handlers"]) {
        const context = contextFromNested({
          matrix: { shard },
          needs: { "ci-plan": { outputs: { api_tear_in_lib: value } } },
        });
        expect(evaluate(String(run["if"]), context)).toBe(
          delegated && shard === "lib",
        );
        expect(evaluate(String(env["API_TEAR_MODELS"]), context)).toBe(
          shard === "api-2" || (shard === "api-1" && delegated)
            ? "other-shard"
            : "",
        );
      }
    }
  }
  expect(host.indexOf(quarantine)).toBeLessThan(host.indexOf(run));
  expect(run["run"]).toContain("set -o pipefail");
  expect(run["run"]).toMatch(/--verify-tear[^\n]*\n\s*echo 'verified=true'/u);
  expect(quarantine["if"]).toBe(run["if"]);
  expect(quarantine["uses"]).toBe("./.github/actions/flaky-test-quarantine");
  expect(run["run"]).toContain("turbo run test:tear --filter=@stll/api");
  expect(run["run"]).toContain("flaky-test-quarantine.ts digest");
  expect(run["run"]).toContain(
    'scripts/test-shards.ts --verify-tear "$output"',
  );
  expect(run["id"]).toBe("api-tear");
  expect(jobs["code-quality-api"]?.outputs["api_tear_verified"]).toBe(
    `\${{ steps.api-tear.outputs.verified }}`,
  );
  for (const [result, proof, blocked] of [
    ["success", "true", false],
    ["success", "", true],
    ["failure", "true", true],
    ["skipped", "", true],
  ] as const) {
    const ctx = contextFromNested({
      always: () => true,
      needs: {
        "ci-plan": { outputs: { api_tear_in_lib: "true" } },
        "code-quality-api": { result, outputs: { api_tear_verified: proof } },
      },
    });
    expect(evaluate(String(verify["if"]), ctx)).toBe(blocked);
  }
  expect(verify["run"]).toContain("exit 1");
});

test("the lib proof requires every model in the API log", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tear-proof-"));
  const file = path.join(dir, "output");
  const models = apiTearModels();
  const check = (log: string) => {
    writeFileSync(file, log);
    return Bun.spawnSync(
      [
        process.execPath,
        path.join(import.meta.dirname, "test-shards.ts"),
        "--verify-tear",
        file,
      ],
      { stderr: "pipe" },
    );
  };
  try {
    expect(check(modelLog(models)).exitCode).toBe(0);
    const missing = check(modelLog(models.slice(1)));
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString()).toContain(String(models[0]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every API plan includes the default Tear owner", () => {
  const settings = readdirSync(
    path.join(import.meta.dirname, "../.github/workflows"),
  ).flatMap((filename) =>
    readFileSync(
      path.join(import.meta.dirname, "../.github/workflows", filename),
      "utf-8",
    )
      .split("\n")
      .filter((line) => line.includes("API_TEAR_MODELS"))
      .map((line) => `${filename}: ${line.trim()}`),
  );
  expect(settings).toEqual([
    `ci.yml: API_TEAR_MODELS: \${{ startsWith(matrix.shard, 'api-') && (matrix.shard != 'api-1' || needs.ci-plan.outputs.api_tear_in_lib == 'true') && 'other-shard' || '' }}`,
  ]);
  // Every plan with an API shard has the first one.
  for (let shards = 1; shards <= API_TEST_SHARD_IDS.length; shards += 1) {
    const plan = planCiApiTests({
      event: "pull_request",
      scopeUnknown: false,
      testJobs: FULL_TEST_JOB_SHARDS,
      select: () => ({
        mode: "selected",
        files: Array.from(
          { length: shards },
          (_, index) => `src/file-${index}.test.ts`,
        ),
        shards,
      }),
    });
    expect(plan).toMatchObject({ type: "run", impact: { shards } });
    expect(plan.type === "run" && plan.matrix.shard).toContain("api-1");
  }
});

test("a pass without the Tear models has a cache key of its own", () => {
  const { tasks } = v.parse(
    v.object({
      tasks: v.record(
        v.string(),
        v.object({
          env: v.optional(v.array(v.string()), []),
          passThroughEnv: v.optional(v.array(v.string()), []),
        }),
      ),
    }),
    Bun.JSONC.parse(
      readFileSync(path.join(import.meta.dirname, "../turbo.json"), "utf-8"),
    ),
  );
  expect(
    Object.entries(tasks).flatMap(([task, { env, passThroughEnv }]) => [
      ...(env.includes("API_TEAR_MODELS") ? [`${task} keyed`] : []),
      ...(passThroughEnv.includes("API_TEAR_MODELS")
        ? [`${task} unkeyed`]
        : []),
    ]),
  ).toEqual(["@stll/api#test:tear keyed"]);
});

test("the Tear runner skips only for the value it knows", () => {
  const run = (models: string) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(
      [
        process.execPath,
        path.join(import.meta.dirname, "run-tear.ts"),
        "--help",
      ],
      { env: { ...process.env, API_TEAR_MODELS: models }, stderr: "pipe" },
    );
    return { exitCode, text: `${stdout.toString()}${stderr.toString()}` };
  };
  expect(run("other-shard")).toEqual({
    exitCode: 0,
    text: "Another job runs the API Tear models.\n",
  });
  const unknown = run("elsewhere");
  expect(unknown.exitCode).not.toBe(0);
  expect(unknown.text).toContain('Unknown API_TEAR_MODELS "elsewhere"');
});

test("dynamic API shard counts certify the selected partition and allow zero API work in rest", () => {
  expect(apiShardValue("rest", 0)).toBe("");
  expect(apiShardValue("web", 0)).toBe("");
  assertApiShardExecuted({
    shard: "rest",
    count: 0,
    taskIds: ["@stll/scripts#test"],
    output: "",
  });
  for (const count of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    for (const [index, shard] of API_TEST_SHARD_IDS.entries()) {
      if (index >= count) {
        expect(() => apiShardValue(shard, count)).toThrow(
          "outside the planned shard count",
        );
        continue;
      }
      const value = `${index + 1}/${count}`;
      expect(apiShardValue(shard, count)).toBe(value);
      assertApiShardExecuted({
        shard,
        count,
        taskIds: ["@stll/api#test"],
        output: `API test shard ${value}: 1/2 files`,
      });
      expect(() =>
        assertApiShardExecuted({
          shard,
          count,
          taskIds: ["@stll/api#test"],
          output: "API test shard 1/13: 1/2 files",
        }),
      ).toThrow("ran no API test files");
    }
  }
});

test("a warning a test task printed starts its line again, once", () => {
  const warning =
    "::warning title=Web test run near its memory limit::unit-1: peak 5.20 of 6.00 GiB";
  expect(
    taskWarnings(
      [
        `\u001B[36m@stll/web:test: \u001B[0m${warning}`,
        `@stll/web:test: ${warning}`,
        "@stll/api:test: ::warning title=API test batch near its memory cap::db batch 1/2",
        '@stll/web:test:   echo "::warning title=quoted::text"',
        "@stll/web:test: ::group::src/a.test.ts",
        "::warning title=already read::by the runner",
      ].join("\n"),
    ),
  ).toEqual([
    warning,
    "::warning title=API test batch near its memory cap::db batch 1/2",
  ]);
});
