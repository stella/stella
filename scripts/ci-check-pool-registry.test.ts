import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  conditionHolds,
  continueOnErrorHolds,
  jobTimeout,
  partitionChecks,
  planChecks,
  type PlannedCheck,
  POOL_CONTEXT_ROOTS,
  POOL_DEADLINE_MARGIN_MINUTES,
  poolContext,
  resolveEnv,
} from "./ci-check-pool";
import {
  CHECK_POOL_JOBS,
  CHECK_POOL_STEP_NAMES,
  checkBudgetMinutes,
  checkBudgetP95Seconds,
  checkPeakRssMiB,
  checkPoolJob,
  checkPoolStepRun,
  FULL_RANGE_HEADROOM,
  type PoolCheck,
  readCheckBudgets,
  readCheckPool,
} from "./ci-check-pool-registry";
import { context, EXPRESSION } from "./ci-check-pool.test-support";
import { ROOT_CHECK_INPUTS } from "./ci-root-checks";
import { evaluate, type Value } from "./github-expression";
import { flattenWorkflowSteps, workflowJobSteps } from "./workflow-steps";

// The pooled check registries, their budgets and the ci.yml pool steps as they
// stand in the repository: an edit to any of them can change these verdicts.

const root = path.resolve(import.meta.dir, "..");
const workflow: unknown = Bun.YAML.parse(
  readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf-8"),
);

test("the three repository partitions separate generator-heavy suites even as timings change", () => {
  const job = "ci-checks-rest";
  const checks = readCheckPool(job);
  const budgets = readCheckBudgets();
  const suites = [
    "scripts/capability-shard-merge.test.ts",
    "scripts/cli-runtime-merge.test.ts",
    "scripts/run-unlisted-script-tests.ts --timeout",
  ];
  for (const weight of [
    (check: PoolCheck) => checkBudgetP95Seconds(budgets, job, check.name),
    (check: PoolCheck) => (check.id === "fork_contributor_commands" ? 600 : 1),
  ]) {
    const partitions = ["1/3", "2/3", "3/3"].map((partition) =>
      partitionChecks(checks, partition, weight),
    );
    expect(
      partitions
        .flat()
        .map(({ name }) => name)
        .toSorted(),
    ).toEqual(checks.map(({ name }) => name).toSorted());
    const owners = suites.map((suite) =>
      partitions.findIndex((part) =>
        part.some(({ run }) => run.includes(suite)),
      ),
    );
    expect(owners.toSorted((left, right) => left - right)).toEqual([0, 1, 2]);
  }
});

test("each pooled job runs its registry from exactly one pool step", () => {
  for (const job of CHECK_POOL_JOBS) {
    const steps = workflowJobSteps(workflow, job);
    const pools = steps.filter((step) => checkPoolJob(step) !== undefined);
    expect(pools.map((step) => [step["name"], checkPoolJob(step)])).toEqual([
      [CHECK_POOL_STEP_NAMES[job], job],
    ]);
    expect(pools.at(0)?.["run"]).toBe(checkPoolStepRun(job));
    expect(checkPoolJob({ run: checkPoolStepRun(job) })).toBe(job);
    // Guards see every pooled check as a step of the job, right after the pool.
    const index = steps.indexOf(pools[0] ?? {});
    const pooled = readCheckPool(job).map(({ name }) => name);
    expect(
      steps.slice(index + 1, index + 1 + pooled.length).map(({ name }) => name),
    ).toEqual(pooled);
  }
});

const SHELL_TIMEOUT_COMMAND = /(?:^|[\s;&|(])timeout(?:\s|$)/mu;

test("the shell timeout pattern finds the command, never a flag or key", () => {
  for (const run of [
    "timeout 30s bun test a.test.ts",
    "timeout -s KILL 30s bun test a.test.ts",
    "timeout --kill-after=10s 30s bash -c 'x'",
    "bun x && timeout 5 y",
    "sudo timeout 90s apt-get update",
  ]) {
    expect(run).toMatch(SHELL_TIMEOUT_COMMAND);
  }
  for (const run of [
    "bun test --timeout 5000 a.test.ts",
    "bun test --timeout=5000 a.test.ts",
    "echo timeout-minutes",
  ]) {
    expect(run).not.toMatch(SHELL_TIMEOUT_COMMAND);
  }
});

test("pooled checks leave their time cap to the pool, never to the runner's speed", () => {
  // The pool stops a check that makes no progress and one past its measured
  // budget. A shell `timeout` inside the command instead stops a check that
  // is working, only slowly on a loaded runner, before the pool can judge it;
  // a declared cap must keep the measured headroom the budget keeps.
  const budgets = readCheckBudgets();
  for (const job of CHECK_POOL_JOBS) {
    for (const pooled of readCheckPool(job)) {
      // Any `timeout` command word, whatever its options; `--timeout` flags
      // and `timeout-minutes` keys are not one.
      expect(pooled.run, `${job}/${pooled.name}`).not.toMatch(
        SHELL_TIMEOUT_COMMAND,
      );
      const measured = budgets[job][pooled.name];
      const longest = Math.max(
        measured?.p99Seconds ?? 0,
        measured?.fullRangeSeconds ?? 0,
      );
      if (pooled.timeoutMinutes !== undefined) {
        expect(
          pooled.timeoutMinutes * 60,
          `${job}/${pooled.name} declares a cap below its measured headroom`,
        ).toBeGreaterThanOrEqual(longest * FULL_RANGE_HEADROOM);
      }
    }
  }
});

test("every pooled check declares its classification and selection inputs", () => {
  for (const job of CHECK_POOL_JOBS) {
    const inputs = ROOT_CHECK_INPUTS[job];
    for (const pooled of readCheckPool(job)) {
      expect(inputs[pooled.name], `${job}/${pooled.name}`).toBeArray();
      const kind = pooled.env["CI_CHECK_KIND"] ?? "";
      expect(["STATIC", "CONTEXTUAL"], pooled.name).toContain(kind);
    }
  }
});

test("pooled conditions keep change selection, receipt reuse and event gates", () => {
  const rest = readCheckPool("ci-checks-rest");
  const policy = readCheckPool("ci-checks-policy");
  const selected = (planned: PlannedCheck[]) =>
    planned.flatMap((entry) => {
      expect(entry.status, entry.check.name).not.toBe("invalid");
      return entry.status === "selected" ? [entry.check.name] : [];
    });
  const narrow = JSON.stringify(["ci-checks-rest/Test oxlint plugins"]);
  const pr = selected(planChecks(rest, context("pull_request", narrow)));
  expect(pr).toContain("Test oxlint plugins");
  expect(pr).not.toContain("Content delivery declarations");
  // A scoped check runs only when root_checks names it (or is empty).
  expect(pr).not.toContain("Workflow YAML");
  // Unscoped checks have no selection gate and always run.
  expect(pr).toContain("Queue authority");
  const queue = selected(planChecks(rest, context("merge_group", "")));
  expect(queue).toContain("Content delivery declarations");
  // The guard compares against the merge group's base, so the queue runs it.
  expect(queue).toContain("Bridge-version guard");
  const reused = selected(
    planChecks(
      policy,
      context("push", "", {
        static_receipts: { outputs: { reuse_static_check_001: "true" } },
      }),
    ),
  );
  expect(reused).not.toContain("Test unsignalled skip detection");
  expect(reused).toContain("Ratchet scanner invariants");
});

test("an unset root check selection keeps every pooled check, as GitHub reads it", () => {
  // A main PR-depth run whose planner was unavailable writes no root_checks
  // output, so toJSON(needs) omits the key. GitHub evaluates the selection
  // gate `root_checks == ''` as true for the unset output; the pool must
  // agree, or main skips the checks every pull request then inherits as red.
  for (const job of CHECK_POOL_JOBS) {
    const checks = readCheckPool(job);
    const names = (rootChecks: Value | undefined) =>
      planChecks(
        checks,
        poolContext({
          github: { event_name: "workflow_dispatch", ref: "refs/heads/main" },
          needs: {
            "ci-plan": {
              outputs: {
                package_checks_required: "true",
                ...(rootChecks === undefined
                  ? {}
                  : { root_checks: rootChecks }),
              },
            },
          },
          steps: {
            checkout: { outcome: "success", outputs: {} },
            install: { outcome: "success", outputs: {} },
          },
          inputs: { depth: "fast", heavy_only: false, pr_depth_only: true },
        }),
      ).flatMap((entry) =>
        entry.status === "selected" ? [entry.check.name] : [],
      );
    const all = JSON.stringify(
      Object.keys(ROOT_CHECK_INPUTS[job]).map((name) => `${job}/${name}`),
    );
    expect(names(undefined), job).toEqual(names(""));
    expect(names(undefined), job).toEqual(names(all));
  }
});

test("pooled env values render like step env", () => {
  const pr = context("pull_request", "");
  const queue = context("merge_group", "");
  const env = {
    BASE_SHA: EXPRESSION(
      "github.event.pull_request.base.sha || github.event.merge_group.base_sha || ''",
    ),
    CHECK_BASE_REF: EXPRESSION(
      "format('origin/{0}', github.base_ref || 'main')",
    ),
    PULL_REQUEST_NUMBER: EXPRESSION("github.event.pull_request.number"),
    AFFECTED_FLAG: EXPRESSION("steps.affected.outputs.flag"),
    STELLA_VERIFY: "check",
  };
  expect(resolveEnv(env, pr)).toEqual({
    BASE_SHA: "base",
    CHECK_BASE_REF: "origin/main",
    PULL_REQUEST_NUMBER: "7",
    AFFECTED_FLAG: "--affected",
    STELLA_VERIFY: "check",
  });
  expect(resolveEnv(env, queue)).toMatchObject({
    BASE_SHA: "queue",
    CHECK_BASE_REF: "origin/main",
    PULL_REQUEST_NUMBER: "",
  });
  expect(() => resolveEnv({ X: `a-${EXPRESSION("github.ref")}` }, pr)).toThrow(
    "embedded expressions unsupported",
  );
  // Every real pooled env value renders in both events.
  for (const job of CHECK_POOL_JOBS) {
    for (const pooled of readCheckPool(job)) {
      expect(() => resolveEnv(pooled.env, pr)).not.toThrow();
      expect(() => resolveEnv(pooled.env, queue)).not.toThrow();
    }
  }
});

test("every pooled check has exactly one budget", () => {
  const budgets = readCheckBudgets(root);
  for (const job of CHECK_POOL_JOBS) {
    const names = readCheckPool(job).map(({ name }) => name);
    expect(Object.keys(budgets[job]).toSorted()).toEqual(names.toSorted());
    for (const name of names) {
      expect(checkBudgetMinutes(budgets, job, name)).toBeGreaterThanOrEqual(5);
      expect(checkPeakRssMiB(budgets, job, name)).toBeGreaterThanOrEqual(1);
    }
  }
  expect(() =>
    checkBudgetMinutes(budgets, "ci-checks-rest", "No such check"),
  ).toThrow("no budget");
  expect(() =>
    checkPeakRssMiB(budgets, "ci-checks-rest", "No such check"),
  ).toThrow("no budget");
});

test("every job that runs the pool declares a timeout the pool's deadline fits under", () => {
  for (const job of CHECK_POOL_JOBS) {
    const timeout = jobTimeout({
      root,
      poolJob: job,
      // A caller of ci.yml names itself in GITHUB_WORKFLOW_REF; the pooled
      // job is still read from ci.yml.
      env: {
        GITHUB_JOB: job,
        GITHUB_WORKFLOW_REF:
          "stella/stella/.github/workflows/main-pr-depth.yml@refs/heads/main",
      },
    });
    expect(timeout?.workflow).toBe(".github/workflows/ci.yml");
    expect(timeout?.minutes).toBeGreaterThan(POOL_DEADLINE_MARGIN_MINUTES);
  }
  expect(
    jobTimeout({ root, poolJob: "ci-checks-rest", env: {} }),
  ).toBeUndefined();
  expect(() =>
    jobTimeout({
      root,
      poolJob: "ci-checks-rest",
      env: {
        GITHUB_JOB: "missing-job",
        GITHUB_WORKFLOW_REF:
          "stella/stella/.github/workflows/ci.yml@refs/heads/main",
      },
    }),
  ).toThrow(
    ".github/workflows/ci.yml: job missing-job must declare a literal timeout-minutes above 3",
  );
});

test("flattening steps that already carry their pooled checks adds none", () => {
  for (const job of CHECK_POOL_JOBS) {
    const steps = workflowJobSteps(workflow, job);
    expect(flattenWorkflowSteps(steps).map(({ name }) => name)).toEqual(
      steps.map(({ name }) => name),
    );
  }
});

test("every real pooled continue-on-error is decidable in both events", () => {
  for (const job of CHECK_POOL_JOBS) {
    for (const pooled of readCheckPool(job)) {
      if (typeof pooled.continueOnError !== "string") {
        continue;
      }
      expect(
        continueOnErrorHolds(
          pooled.continueOnError,
          context("merge_group", ""),
        ),
        pooled.name,
      ).toBe(true);
      expect(
        continueOnErrorHolds(
          pooled.continueOnError,
          context("pull_request", ""),
        ),
        pooled.name,
      ).toBe(false);
    }
  }
});

test("every real pooled condition is decidable in both events", () => {
  // The pool decides `cancelled()` but no other status function, so a
  // condition such as `success()` would fail the pool step at run time.
  for (const job of CHECK_POOL_JOBS) {
    for (const pooled of readCheckPool(job)) {
      for (const event of ["pull_request", "merge_group"]) {
        expect(
          () => conditionHolds(pooled.condition, context(event, "")),
          `${job}: ${pooled.name}`,
        ).not.toThrow();
      }
    }
  }
});

test("every pooled expression reads only contexts the pool provides", () => {
  const roots = new Set<string>();
  const recording = {
    values: {},
    status: { cancelled: false },
    fallback: (reference: string) => {
      roots.add(reference.split(".")[0] ?? reference);
      return null;
    },
  };
  for (const job of CHECK_POOL_JOBS) {
    for (const pooled of readCheckPool(job)) {
      const expressions = [
        pooled.condition,
        ...Object.values(pooled.env).filter((value) => value.includes("${{")),
        ...(typeof pooled.continueOnError === "string"
          ? [pooled.continueOnError]
          : []),
      ];
      for (const expression of expressions) {
        roots.clear();
        evaluate(expression, recording);
        for (const read of roots) {
          expect(
            POOL_CONTEXT_ROOTS.some((known) => known === read),
            `${job}/${pooled.name} reads \`${read}\`, which the pool does not hand over`,
          ).toBe(true);
        }
      }
    }
  }
});

test("the generated manifest guard defers the scan engine outside PR depth runs and typecheck coverage to its job", () => {
  const guard = readCheckPool("ci-checks-rest").find(
    ({ name }) => name === "Generated files manifest guard",
  );
  expect(guard).toBeDefined();
  if (guard === undefined) {
    return;
  }
  const deferred = (inputs: Value, outputs: Record<string, string> = {}) => {
    const [planned] = planChecks(
      [guard],
      context(
        "merge_group",
        "",
        {},
        {
          inputs,
          outputs: { scan_engine_wasm_required: "true", ...outputs },
        },
      ),
    );
    expect(planned?.status).toBe("selected");
    return planned?.status === "selected"
      ? planned.env["GENERATED_CHECKS_IN_OTHER_JOBS"]
      : undefined;
  };
  expect(deferred({ pr_depth_only: true })).toBe('["","","","",""]');
  expect(deferred({ pr_depth_only: false })).toBe(
    '["scan-engine-wasm","heic-decoder-wasm","pst-reader-wasm","recording-wasm",""]',
  );
  // Push and merge-group runs have no inputs: GitHub renders them as null.
  expect(deferred(null)).toBe(
    '["scan-engine-wasm","heic-decoder-wasm","pst-reader-wasm","recording-wasm",""]',
  );
  // code-quality-web-rest runs the full typecheck coverage in this run.
  expect(
    deferred(null, { package_checks_required: "true", trusted: "true" }),
  ).toBe(
    '["scan-engine-wasm","heic-decoder-wasm","pst-reader-wasm","recording-wasm","api-typecheck-projects"]',
  );
});
