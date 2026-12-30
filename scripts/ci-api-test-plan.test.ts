import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  restrictApiTestFiles,
  selectApiTestFiles,
} from "../apps/api/scripts/test-file-shards";
import { loadTestDurationWeights } from "../apps/api/scripts/test-timings";
import {
  allApiTests,
  buildImportGraph,
  selectApiTestImpact,
} from "./api-test-impact";
import { withRepository } from "./api-test-impact.test-support";
import { FULL_TEST_JOB_SHARDS } from "./api-test-shard-plan";
import { selectedTestJobs } from "./ci-affected-selection";
import {
  parseApiTestImpact,
  planCiApiTests,
  selectCiApiTests,
  serializeApiTestFilesOutput,
} from "./ci-api-test-plan";
import { PLAN_SELECTION_LIMITS } from "./plan-output-codec";
import { workflowJobSteps } from "./workflow-steps";

afterEach(() => {
  mock.restore();
});

const selected = () => ({
  mode: "selected" as const,
  files: ["src/a.test.ts", "src/b.test.ts"],
  shards: 2,
});

const matrixShards = (plan: ReturnType<typeof planCiApiTests>) => {
  expect(plan.type).toBe("run");
  if (plan.type !== "run") {
    throw new TypeError("Expected API test plan to run");
  }
  return plan.matrix.shard;
};

const MISSING_DURATIONS =
  "::warning::API test durations are missing; sizing shards by the number of files.";

test("a plan without generated sources runs every API test, one without durations keeps its selection", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "api-plan-inputs-"));
  try {
    const file = (name: string, contents: string) => {
      const target = path.join(directory, name);
      writeFileSync(target, contents);
      return target;
    };
    const recorded = file(
      "recorded.json",
      '{"src/a.test.ts":{"seconds":2,"source":"measured"}}',
    );
    for (const folder of ["apps/api/src/tests", "packages", "apps/web"]) {
      mkdirSync(path.join(directory, folder), { recursive: true });
    }
    file(
      "turbo.json",
      '{"tasks":{"@stll/api#test":{"inputs":["$TURBO_DEFAULT$"]}}}',
    );
    file("apps/api/package.json", '{"name":"@stll/api"}');
    file("apps/api/src/tests/setup-env.ts", "export {};");
    file("apps/api/src/a.ts", "export const a = 1;");
    file("apps/api/src/a.test.ts", 'import "./a";');
    file("apps/api/src/b.test.ts", "export {};");
    const plan = (
      durationPath: string | undefined,
      runtimeSourcesReady: boolean,
    ) =>
      planCiApiTests({
        event: "pull_request",
        scopeUnknown: false,
        testJobs: FULL_TEST_JOB_SHARDS,
        select: () =>
          selectCiApiTests({
            changed: ["apps/api/src/a.ts"],
            durationPath,
            root: directory,
            runtimeSourcesReady,
          }),
      });
    expect(plan(recorded, true).impact).toEqual({
      mode: "selected",
      files: ["src/a.test.ts"],
      shards: 1,
    });
    const { impact, ...rest } = plan(recorded, false);
    expect(impact).toEqual({ mode: "all", files: [], shards: 12 });
    expect(rest.type).toBe("run");
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    const warnings = () =>
      log.mock.calls.flat().filter((line) => line === MISSING_DURATIONS);
    expect(plan(recorded, true).impact.mode).toBe("selected");
    expect(warnings()).toEqual([]);
    for (const durationPath of [
      undefined,
      "",
      path.join(directory, "absent.json"),
      file("broken.json", "{"),
      file("invalid.json", '{"src/a.test.ts":{"seconds":"2"}}'),
      file("empty.json", "{}"),
    ]) {
      log.mockClear();
      expect(plan(durationPath, true), String(durationPath)).toEqual(
        plan(recorded, true),
      );
      expect(warnings(), String(durationPath)).toEqual([MISSING_DURATIONS]);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const HANDLER = "apps/api/src/handler.ts";

test.each([
  { selection: "known", durations: "missing", mode: "selected" },
  { selection: "unknown", durations: "recorded", mode: "all" },
  { selection: "unknown", durations: "missing", mode: "all" },
] as const)(
  "a selection that is $selection with durations $durations runs $mode",
  ({ selection, durations, mode }) => {
    const unknown = [
      { reason: "unreadable diff", changed: [HANDLER], scopeUnknown: true },
      { reason: "deleted file", changed: ["apps/api/src/deleted.ts"] },
      {
        reason: "unparsable file",
        changed: [HANDLER],
        text: "export const = ;",
      },
      {
        reason: "missing import",
        changed: [HANDLER],
        text: 'import "./none";',
      },
      {
        reason: "missing import in an unchanged file",
        changed: [HANDLER],
        file: "apps/api/src/unchanged.test.ts",
        text: 'import "./none";',
      },
    ];
    const cases =
      selection === "unknown"
        ? unknown
        : [{ reason: "readable diff", changed: [HANDLER] }];
    for (const { reason, changed, ...given } of cases) {
      withRepository((root, write) => {
        write(
          "recorded.json",
          '{"src/handler.test.ts":{"seconds":2,"source":"measured"}}',
        );
        if ("text" in given) {
          write("file" in given ? given.file : HANDLER, given.text);
        }
        const { impact } = planCiApiTests({
          event: "pull_request",
          scopeUnknown: "scopeUnknown" in given,
          testJobs: FULL_TEST_JOB_SHARDS,
          select: () =>
            selectCiApiTests({
              changed,
              durationPath: path.join(root, `${durations}.json`),
              root,
              runtimeSourcesReady: true,
            }),
        });
        expect(impact, reason).toEqual(
          mode === "all"
            ? allApiTests()
            : { mode, files: ["src/handler.test.ts"], shards: 1 },
        );
      });
    }
  },
);

// A planner that starts before its inputs exist still answers: without the
// durations every file weighs the same, without the generated sources every
// test that reaches one is selected. Only the order of the steps shows it.
test("the plan prepares what the API test planners read before they run", () => {
  const root = path.resolve(import.meta.dir, "..");
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf-8"),
  );
  const steps = workflowJobSteps(workflow, "ci-plan");
  const scripts = steps.map((step) =>
    Array.from(
      // The changed-paths question decides whether to generate, so it runs
      // before the sources exist and never reads the graph.
      String(step["run"]).matchAll(
        /\bbun (?<script>scripts\/[\w-]+\.ts)(?! --changed-paths-only)/gu,
      ),
      (match) => match.groups?.["script"] ?? "",
    ),
  );
  const graph = buildImportGraph(root, [...new Set(scripts.flat())]);
  const installed = steps.findIndex((step) => step["id"] === "api-test-deps");
  const planners = steps.flatMap((step, index) =>
    index > installed &&
    String(step["if"]).includes("steps.api-test-deps.outcome") &&
    scripts[index]?.some((script) =>
      graph.closure(script).has("scripts/api-test-impact.ts"),
    )
      ? [{ index, name: String(step["name"]) }]
      : [],
  );
  const names = planners.map(({ name }) => name);
  expect(names).toContain("Select affected API test files");
  expect(names).toContain("Select affected Postgres test files");
  const first = Math.min(...planners.map(({ index }) => index));
  const at = (id: string) => {
    const index = steps.findIndex((step) => step["id"] === id);
    expect(index, id).toBeGreaterThan(-1);
    return index;
  };
  expect(at("api-runtime-sources")).toBeLessThan(first);
  expect(at("api-test-duration-cache")).toBeLessThan(at("api-test-durations"));
  expect(at("api-test-durations")).toBeLessThan(first);
  expect(steps[at("api-test-durations")]?.["run"]).toContain(
    'echo "API_TEST_DURATIONS_FILE=$RUNNER_TEMP/api-test-durations.json" >> "$GITHUB_ENV"',
  );
});

// The slowest files of one selection, with the seconds main recorded for them.
const RECORDED_SECONDS = {
  "src/answer-again-refusals.test.ts": 79,
  "src/answer-again.test.ts": 142,
  "src/browse-web-conversation.test.ts": 115,
  "src/desktop-wall.test.ts": 89,
  "src/document-edit-tools.test.ts": 85,
  "src/live-reload-parity-0.test.ts": 85,
  "src/live-reload-parity-1.test.ts": 142,
  "src/live-reload-parity-4.test.ts": 172,
  "src/live-reload-parity-properties.test.ts": 280,
  "src/new-chat-local-run.test.ts": 97,
  "src/provider-request-cache.test.ts": 155,
  "src/provider-request-schemas-0.test.ts": 199,
  "src/provider-request-schemas-1.test.ts": 192,
  "src/provider-request-schemas-2.test.ts": 125,
  "src/provider-wire-transcripts.test.ts": 146,
  "src/saved-state-compat-0.test.ts": 123,
  "src/saved-state-compat-3.test.ts": 107,
  "src/saved-state-compat-4.test.ts": 130,
  "src/send-message-refused-settings.test.ts": 123,
  "src/stored-parts-send-mode.test.ts": 132,
};

test("recorded seconds size the shards, and without any the number of files does", () => {
  withRepository((root, write) => {
    for (const file of Object.keys(RECORDED_SECONDS)) {
      write(`apps/api/${file}`, 'import "./handler";');
    }
    write(
      "durations.json",
      JSON.stringify(
        Object.fromEntries(
          Object.entries({
            ...RECORDED_SECONDS,
            "src/handler.test.ts": 1,
          }).map(([file, seconds]) => [file, { seconds, source: "measured" }]),
        ),
      ),
    );
    const select = (durations: string) =>
      selectApiTestImpact({
        root,
        changed: ["apps/api/src/handler.ts"],
        durationPath: durations && path.join(root, durations),
      });
    const recorded = select("durations.json");
    // 2719 seconds.
    expect(recorded.shards).toBe(3);
    write("empty.json", "{}");
    write("broken.json", "{");
    let written = recorded.files.length;
    for (const [files, shards] of [
      [21, 3],
      [30, 3],
      [31, 4],
      [150, 12],
    ] as const) {
      for (; written < files; written++) {
        write(`apps/api/src/more-${written}.test.ts`, 'import "./handler";');
      }
      const { files: measured } = select("durations.json");
      expect(measured).toHaveLength(files);
      for (const unmeasured of [
        "",
        "missing.json",
        "empty.json",
        "broken.json",
      ]) {
        const name = `${files} files, ${unmeasured}`;
        const impact = select(unmeasured);
        expect(impact, name).toEqual({
          mode: "selected",
          files: measured,
          shards,
        });
        // What the planned jobs run, chosen the way the runner chooses it.
        const suite = restrictApiTestFiles(
          [...measured, "src/unrelated.test.ts"],
          serializeApiTestFilesOutput(impact.files),
        );
        const durations = loadTestDurationWeights({
          files: suite,
          path: unmeasured && path.join(root, unmeasured),
          notice: () => undefined,
        });
        const run = matrixShards(
          planCiApiTests({
            event: "pull_request",
            scopeUnknown: false,
            testJobs: FULL_TEST_JOB_SHARDS,
            select: () => impact,
          }),
        )
          .filter((shard) => shard.startsWith("api-"))
          .flatMap(
            (shard) =>
              selectApiTestFiles({
                files: suite,
                durations,
                shardValue: `${shard.slice("api-".length)}/${impact.shards}`,
              }).testPaths,
          );
        expect(run.toSorted(), name).toEqual(measured.toSorted());
      }
    }
  });
});

test("a source of a generated module selects the tests that reach that module", () => {
  withRepository((root, write) => {
    // The generated file names no import of the package it is built from.
    write(
      "apps/api/src/mcp/generated/capability-dispatch.ts",
      "export const dispatch = {};",
    );
    write(
      "apps/api/src/run.ts",
      'export { dispatch } from "./mcp/generated/capability-dispatch";',
    );
    write("apps/api/src/run.test.ts", 'import "./run";');
    write("packages/example/src/schema.ts", "export const schema = 1;");
    write("packages/example/src/schema.test.ts", 'import "./schema";');
    const select = (changed: string) =>
      selectApiTestImpact({ root, changed: [changed] });
    expect(select("packages/example/src/schema.ts")).toMatchObject({
      mode: "selected",
      files: ["src/run.test.ts"],
    });
    expect(select("packages/example/src/schema.test.ts").mode).toBe("none");
  });
});

test("pull requests omit idle API runners and keep the rest/web runners", () => {
  const plan = planCiApiTests({
    event: "pull_request",
    scopeUnknown: false,
    testJobs: ["rest", "web"],
    select: () => {
      throw new Error("selector should not run");
    },
  });
  expect(matrixShards(plan)).toEqual(["rest", "web"]);
  expect(plan.impact.mode).toBe("none");
  expect(
    matrixShards(
      planCiApiTests({
        event: "pull_request",
        scopeUnknown: false,
        testJobs: FULL_TEST_JOB_SHARDS,
        select: () => ({ mode: "none", files: [], shards: 0 }),
      }),
    ),
  ).toEqual(["rest", "web"]);
  expect(
    matrixShards(
      planCiApiTests({
        event: "pull_request",
        scopeUnknown: false,
        testJobs: FULL_TEST_JOB_SHARDS,
        select: selected,
      }),
    ),
  ).toEqual(["api-1", "api-2", "rest", "web"]);
});

test("dispatches and unreadable scopes retain every API shard without invoking the selector", () => {
  for (const [event, scopeUnknown] of [
    ["workflow_dispatch", false],
    ["pull_request", true],
  ] as const) {
    const plan = planCiApiTests({
      event,
      scopeUnknown,
      testJobs: ["rest"],
      select: () => {
        throw new Error("selector should not run");
      },
    });
    expect(plan.impact).toEqual(allApiTests());
    expect(matrixShards(plan)).toEqual([
      "api-1",
      "api-2",
      "api-3",
      "api-4",
      "api-5",
      "api-6",
      "api-7",
      "api-8",
      "api-9",
      "api-10",
      "api-11",
      "api-12",
      "rest",
      "web",
    ]);
  }
});

test("crashes and malformed selector output cannot remove API work", () => {
  expect(
    planCiApiTests({
      event: "pull_request",
      scopeUnknown: false,
      testJobs: FULL_TEST_JOB_SHARDS,
      select: () => {
        throw new Error("planted crash");
      },
    }).impact,
  ).toEqual(allApiTests());
  for (const output of [
    "bad JSON",
    "{}",
    '{"mode":"none","files":[],"shards":4}',
    '{"mode":"selected","files":[],"shards":0}',
    JSON.stringify({ ...selected(), shards: 4 }),
    JSON.stringify({
      ...selected(),
      files: ["src/a.test.ts", "src/a.test.ts"],
    }),
    JSON.stringify({
      ...selected(),
      files: ["src/../../outside.test.ts", "src/a.test.ts"],
    }),
  ]) {
    expect(parseApiTestImpact(output)).toEqual(allApiTests());
  }
  expect(parseApiTestImpact(JSON.stringify(selected()))).toEqual(selected());
});

test("merge groups select the batch union without narrowing API test files", () => {
  const options = {
    event: "merge_group",
    scopeUnknown: false,
    testJobs: ["rest"],
    select: () => {
      throw new Error("merge groups must retain whole affected API suites");
    },
  } as const;
  expect(matrixShards(planCiApiTests(options))).toEqual(["rest"]);
  expect(
    planCiApiTests({
      ...options,
      testJobs: FULL_TEST_JOB_SHARDS,
    }).impact,
  ).toEqual(allApiTests());
  expect(
    matrixShards(planCiApiTests({ ...options, scopeUnknown: true })),
  ).toHaveLength(FULL_TEST_JOB_SHARDS.length);
});

test("plans skip exactly when no selected shard survives", async () => {
  await assertProperty(
    "plans skip exactly when no selected shard survives",
    fc.property(
      fc.subarray([...FULL_TEST_JOB_SHARDS]),
      fc.constantFrom("pull_request", "merge_group", "workflow_dispatch"),
      fc.boolean(),
      fc.integer({ min: 0, max: 3 }),
      (testJobs, event, scopeUnknown, apiShards) => {
        const plan = planCiApiTests({
          event,
          scopeUnknown,
          testJobs,
          select: () =>
            apiShards === 0
              ? { mode: "none", files: [], shards: 0 }
              : {
                  mode: "selected",
                  files: Array.from(
                    { length: apiShards },
                    (_, index) => `src/${index}.test.ts`,
                  ),
                  shards: apiShards,
                },
        });
        const scopedEvent =
          !scopeUnknown && ["pull_request", "merge_group"].includes(event);
        const expectedShards = FULL_TEST_JOB_SHARDS.filter(
          (shard) => !scopedEvent || testJobs.includes(shard),
        ).filter(
          (shard) =>
            !shard.startsWith("api-") ||
            event === "merge_group" ||
            !scopedEvent ||
            Number(shard.slice(4)) <= apiShards,
        );

        expect(plan.type === "skip").toBe(expectedShards.length === 0);
        if (plan.type === "run") {
          expect(plan.matrix.shard.length).toBeGreaterThan(0);
          expect([...plan.matrix.shard]).toEqual(expectedShards);
        }
      },
    ),
  );
});

test("every planned matrix job gates on its matching required output", () => {
  const workflow = v.parse(
    v.object({
      jobs: v.record(
        v.string(),
        v.object({
          if: v.optional(v.string()),
          strategy: v.optional(v.object({ matrix: v.optional(v.unknown()) })),
        }),
      ),
    }),
    Bun.YAML.parse(
      readFileSync(
        path.join(import.meta.dirname, "../.github/workflows/ci.yml"),
        "utf-8",
      ),
    ),
  );
  const plannedJobs = Object.entries(workflow.jobs).filter(
    ([, job]) =>
      typeof job.strategy?.matrix === "string" &&
      /^\$\{\{ fromJSON\(needs\.ci-plan\.outputs\.[a-z0-9_]+\) \}\}$/u.test(
        job.strategy.matrix,
      ),
  );
  expect(plannedJobs.length).toBeGreaterThan(0);
  for (const [name, job] of plannedJobs) {
    const matrix = job.strategy?.matrix;
    const matrixOutput =
      typeof matrix === "string"
        ? /outputs\.([a-z0-9_]+)\)/u.exec(matrix)?.at(1)
        : undefined;
    if (matrixOutput === undefined) {
      throw new TypeError(`${name} matrix names no ci-plan output`);
    }
    expect(matrixOutput, `${name} matrix output`).toEndWith("_matrix");
    const requiredOutput = `${matrixOutput.slice(0, -"matrix".length)}required`;
    expect(job.if, `${name} must gate its planned matrix`).toContain(
      `needs.ci-plan.outputs.${requiredOutput} == 'true'`,
    );
  }
});

test("matrix admission follows the executable Turbo test plan", () => {
  const turboPlan = (packages: readonly string[]) =>
    JSON.stringify({
      tasks: packages.map((packageName) => ({
        package: packageName,
        task: "test",
      })),
    });
  expect(selectedTestJobs(turboPlan(["@stll/web"]))).toEqual(["web"]);
  expect(selectedTestJobs(turboPlan(["@stll/api"]))).toEqual(
    FULL_TEST_JOB_SHARDS.filter((shard) => shard !== "rest" && shard !== "web"),
  );
  expect(selectedTestJobs(turboPlan([]))).toEqual([]);
});

test("an empty API selection reaches the shards as no explicit selection", () => {
  const files = ["src/a.test.ts", "src/b.test.ts"];
  expect(serializeApiTestFilesOutput([])).toBe("");
  expect(restrictApiTestFiles(files, serializeApiTestFilesOutput([]))).toEqual(
    files,
  );
  expect(
    restrictApiTestFiles(files, serializeApiTestFilesOutput(["src/b.test.ts"])),
  ).toEqual(["src/b.test.ts"]);
});

test("a selection of any size runs its files within the output limit", async () => {
  // Names that barely compress, so a selection can reach the limit.
  const suite = Array.from(
    { length: 5000 },
    (_, index) => `src/${Bun.hash(String(index)).toString(36)}.test.ts`,
  );
  const modes = new Set<string>();
  await assertProperty(
    "a selection of any size runs its files within the output limit",
    fc.property(
      fc.integer({ min: 8, max: suite.length }),
      fc.integer({ min: 1, max: 8 }),
      (size, shards) => {
        const files = suite.slice(0, size);
        const { impact } = planCiApiTests({
          event: "pull_request",
          scopeUnknown: false,
          testJobs: FULL_TEST_JOB_SHARDS,
          select: () => ({ mode: "selected", files, shards }),
        });
        modes.add(impact.mode);
        const output = serializeApiTestFilesOutput(impact.files);
        expect(output.length).toBeLessThanOrEqual(PLAN_SELECTION_LIMITS.api);
        expect(restrictApiTestFiles(suite, output)).toEqual(
          impact.mode === "all" ? suite : files,
        );
        if (impact.mode === "all") {
          expect(impact).toEqual(allApiTests());
        }
      },
    ),
  );
  expect([...modes].toSorted()).toEqual(["all", "selected"]);
});
