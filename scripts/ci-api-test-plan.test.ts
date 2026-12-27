import { expect, test } from "bun:test";
import fc from "fast-check";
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

import { restrictApiTestFiles } from "../apps/api/scripts/test-file-shards";
import { allApiTests } from "./api-test-impact";
import { FULL_TEST_JOB_SHARDS } from "./api-test-shard-plan";
import { selectedTestJobs } from "./ci-affected-selection";
import {
  parseApiTestImpact,
  planCiApiTests,
  selectCiApiTests,
  serializeApiTestFilesOutput,
} from "./ci-api-test-plan";
import { PLAN_SELECTION_LIMITS } from "./plan-output-codec";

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

test("a selection without its generated sources or durations runs every API test", () => {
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
    for (const [durationPath, ready] of [
      [recorded, false],
      [undefined, true],
      ["", true],
      [path.join(directory, "absent.json"), true],
      [file("broken.json", "{"), true],
      [file("empty.json", "{}"), true],
    ] as const) {
      const { impact, ...rest } = plan(durationPath, ready);
      expect(impact, String(durationPath)).toEqual({
        mode: "all",
        files: [],
        shards: 12,
      });
      expect(rest.type).toBe("run");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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

test("plans skip exactly when no selected shard survives", () => {
  assertProperty(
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

test("a selection of any size runs its files within the output limit", () => {
  // Names that barely compress, so a selection can reach the limit.
  const suite = Array.from(
    { length: 5000 },
    (_, index) => `src/${Bun.hash(String(index)).toString(36)}.test.ts`,
  );
  const modes = new Set<string>();
  assertProperty(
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
