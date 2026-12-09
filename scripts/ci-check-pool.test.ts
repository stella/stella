import { expect, test } from "bun:test";
import fc from "fast-check";
import {
  closeSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";

import {
  blockingFailures,
  checkLogText,
  type CheckResult,
  conditionHolds,
  continueOnErrorHolds,
  effectiveBudgetMinutes,
  failedCheckAnnotation,
  failedCheckCause,
  finishedCheckLine,
  jobStartedAt,
  jobTimeout,
  type Launched,
  madeProgress,
  memoryBudgetMiB,
  partitionChecks,
  peakAboveDeclared,
  planChecks,
  type PlannedCheck,
  POOL_CONTEXT_ROOTS,
  POOL_DEADLINE_MARGIN_MINUTES,
  poolContext,
  poolDeadline,
  processLauncher,
  processTree,
  procStatRow,
  psSeconds,
  readCheckLog,
  resolveEnv,
  runChecks,
  runnerMemoryBytes,
  runnerWorkerStartedAt,
  selectChecks,
  stillRunningLines,
  stopDetail,
  summaryTable,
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
  parseCheckBudgets,
  parseCheckPool,
  type PoolCheck,
  readCheckBudgets,
  readCheckPool,
} from "./ci-check-pool-registry";
import { ROOT_CHECK_INPUTS } from "./ci-root-checks";
import { evaluate, type Value } from "./github-expression";
import { flattenWorkflowSteps, workflowJobSteps } from "./workflow-steps";

const root = path.resolve(import.meta.dir, "..");
const workflow: unknown = Bun.YAML.parse(
  readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf-8"),
);

const check = (name: string, extra: Partial<PoolCheck> = {}): PoolCheck => ({
  name,
  id: undefined,
  condition: "true",
  run: "true",
  env: {},
  timeoutMinutes: undefined,
  continueOnError: undefined,
  step: { name },
  ...extra,
});

test("an exact named subset retains manifest order", () => {
  const checks = [check("First"), check("Second"), check("Third")];
  expect(selectChecks(checks, "Third,First").map(({ name }) => name)).toEqual([
    "First",
    "Third",
  ]);
  expect(selectChecks(checks, undefined)).toEqual(checks);
  expect(() => selectChecks(checks, "First,Missing")).toThrow(
    "Unknown check name(s): Missing",
  );
});

test("checkBudgetP95Seconds caps unmeasured check weights so timeout ceilings do not skew partitions", () => {
  const budgets = {
    "ci-checks-policy": {},
    "ci-checks-rest": {
      Measured: {
        minutes: 5,
        samples: 10,
        p95Seconds: 42,
        p99Seconds: 50,
        peakRssMiB: 256,
      },
      Unmeasured: {
        minutes: 20,
        samples: 0,
        p95Seconds: 0,
        p99Seconds: 0,
        peakRssMiB: 512,
      },
    },
    "code-quality-web-rest": {},
  };
  expect(checkBudgetP95Seconds(budgets, "ci-checks-rest", "Measured")).toBe(42);
  expect(checkBudgetP95Seconds(budgets, "ci-checks-rest", "Unmeasured")).toBe(
    60,
  );
  expect(checkBudgetP95Seconds(budgets, "ci-checks-rest", "Missing")).toBe(60);
});

test("weighted matrix partitions balance heavy checks across bins and keep registry order", () => {
  const checks = [
    check("HeavyA"),
    check("LightA"),
    check("LightB"),
    check("HeavyB"),
    check("Medium"),
    check("LightC"),
  ];
  const weights: Record<string, number> = {
    HeavyA: 500,
    HeavyB: 200,
    Medium: 120,
    LightA: 10,
    LightB: 10,
    LightC: 10,
  };
  const weight = (entry: PoolCheck) => weights[entry.name] ?? 1;
  const part1 = partitionChecks(checks, "1/2", weight).map(({ name }) => name);
  const part2 = partitionChecks(checks, "2/2", weight).map(({ name }) => name);
  expect([...part1, ...part2].toSorted()).toEqual(
    checks.map(({ name }) => name).toSorted(),
  );
  // HeavyA (500) goes to bin 1; HeavyB (200) + Medium (120) + lights go to bin 2.
  expect(part1).toEqual(["HeavyA"]);
  expect(part2).toEqual(["LightA", "LightB", "HeavyB", "Medium", "LightC"]);
});

test("matrix partitions cover every pooled check exactly once", () => {
  const checks = [check("First"), check("Second"), check("Third")];
  const selected = ["1/2", "2/2"].flatMap((partition) =>
    partitionChecks(checks, partition),
  );
  expect(selected.map(({ name }) => name).toSorted()).toEqual(
    checks.map(({ name }) => name).toSorted(),
  );
  expect(new Set(selected).size).toBe(checks.length);
  expect(() => partitionChecks(checks, "3/2")).toThrow(
    "CI_CHECK_POOL_PARTITION must have the form <index>/<count>",
  );
});

test("failed checks emit one annotation with their first actionable cause", () => {
  const result = { name: "Unit tests", detail: "exit code 1" };
  // Bun prints a test's error before its (fail) line; a later test's error is
  // not the first failure's cause.
  expect(
    failedCheckAnnotation(
      result,
      "(pass) earlier\nerror: expected A\n(fail) test A\nerror: expected B\n(fail) test B",
    ),
  ).toBe(
    "::error title=FAILED check%3A Unit tests::(fail) test A -- error: expected A",
  );
  // Output after the marker belongs to the next test, so a failed test
  // without its own diagnostic is named alone.
  expect(
    failedCheckAnnotation(
      result,
      "(pass) earlier\n(fail) parser > rejects invalid input\ntrace\nerror: expected a value\n(fail) later",
    ),
  ).toBe(
    "::error title=FAILED check%3A Unit tests::(fail) parser > rejects invalid input",
  );
  expect(
    failedCheckAnnotation(result, "loading\nERROR: compiler stopped"),
  ).toBe("::error title=FAILED check%3A Unit tests::ERROR: compiler stopped");
  expect(failedCheckAnnotation(result, "loading\nno diagnostic")).toBe(
    "::error title=FAILED check%3A Unit tests::exit code 1",
  );
});

test("a check that passes its own tests reports its first finding, never a passing test", () => {
  const result = { name: "CI network step retries and timeouts", detail: "x" };
  expect(
    failedCheckAnnotation(
      result,
      [
        "bun test v1.4.3 (c6da4a4d3)",
        "",
        "::group::scripts/check-ci-network-steps.test.ts:",
        "(pass) shell detection > curl with its own retry-all-errors budget counts as retried [0.09ms]",
        "(pass) allowlist > every entry needs a reason [1.10ms]",
        "::endgroup::",
        "",
        " 43 pass",
        " 0 fail",
        " 46 expect() calls",
        "Ran 43 tests across 1 file. [119.00ms]",
        ".github/actions/build-web-image/action.yml: Report carried web asset and image sizes: route docker pull through scripts/retry.sh",
        ".github/workflows/release.yml: prepare-web-image: docker pull needs a step timeout-minutes",
      ].join("\n"),
    ),
  ).toBe(
    "::error title=FAILED check%3A CI network step retries and timeouts::.github/actions/build-web-image/action.yml: Report carried web asset and image sizes: route docker pull through scripts/retry.sh",
  );
  // A finding is named by its path, even one with a line and no extension.
  expect(
    failedCheckAnnotation(
      { name: "Ratchet guard", detail: "x" },
      "bun test v1.4.3 (c6da4a4d3)\n(pass) ratchet > counts [1ms]\napps/web/Dockerfile:15: uncataloged env PREVIOUS_WEB_IMAGE\nerror: script exited with code 1",
    ),
  ).toBe(
    "::error title=FAILED check%3A Ratchet guard::apps/web/Dockerfile:15: uncataloged env PREVIOUS_WEB_IMAGE",
  );
  // A word that merely contains "error" is not an error line.
  expect(
    failedCheckAnnotation(
      { name: "Policy", detail: "exit code 1" },
      "(pass) retry-all-errors budget [1ms]\nchecking mirrors\nnothing matched",
    ),
  ).toBe("::error title=FAILED check%3A Policy::exit code 1");
});

test("failed check annotations escape and truncate their messages", () => {
  const cause = `error: 100%\rnext${"x".repeat(600)}`;
  const annotation = failedCheckAnnotation(
    { name: "Policy, checks", detail: "exit code 2" },
    cause,
  );
  expect(annotation).toStartWith(
    "::error title=FAILED check%3A Policy%2C checks::error: 100%25",
  );
  expect(annotation).toContain("%0Dnext");
  const message = annotation.slice(annotation.indexOf("::", 2) + 2);
  expect(
    message
      .replaceAll("%0A", "\n")
      .replaceAll("%0D", "\r")
      .replaceAll("%25", "%"),
  ).toHaveLength(500);
  expect(
    failedCheckAnnotation(
      { name: "Fallback", detail: "exit%\r\ncode 2" },
      "no diagnostic",
    ),
  ).toEndWith("::exit%25%0D%0Acode 2");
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

test("the registry rejects fields the pool cannot honour", () => {
  const entry = (fields: string) =>
    `checks:\n  - name: A\n    if: \${{ true }}\n    run: echo\n${fields}`;
  expect(parseCheckPool(entry(""))).toHaveLength(1);
  for (const field of [
    "    uses: actions/checkout@v4\n",
    "    background: true\n",
    "    shell: sh\n",
    "    timeout-minutes: 0\n",
  ]) {
    expect(() => parseCheckPool(entry(field))).toThrow(
      /unsupported fields|timeout-minutes/u,
    );
  }
  expect(() =>
    parseCheckPool(`${entry("")}  - name: A\n    if: x\n    run: y\n`),
  ).toThrow("unique");
  expect(() => parseCheckPool(entry("    continue-on-error: 1\n"))).toThrow(
    "invalid continue-on-error",
  );
  // Guards read the entry as a step, so they see its continue-on-error too.
  const queueOnly = `\${{ github.event_name == 'merge_group' }}`;
  const lenient = entry(`    continue-on-error: ${queueOnly}\n`);
  expect(parseCheckPool(lenient)[0]).toMatchObject({
    continueOnError: queueOnly,
    step: { "continue-on-error": queueOnly },
  });
});

type ContextExtra = {
  inputs?: Value;
  outputs?: Record<string, string>;
};
const context = (
  event: string,
  rootChecks: string,
  steps = {},
  { inputs = null, outputs = {} }: ContextExtra = {},
) =>
  poolContext({
    github: {
      event_name: event,
      base_ref: event === "pull_request" ? "main" : "",
      repository: "owner/name",
      token: "token",
      event:
        event === "pull_request"
          ? { pull_request: { number: 7, base: { sha: "base" } } }
          : { merge_group: { base_sha: "queue", head_ref: "refs/x" } },
    },
    needs: {
      "ci-plan": {
        outputs: {
          package_checks_required: "true",
          root_checks: rootChecks,
          ...outputs,
        },
      },
    },
    steps: {
      checkout: { outcome: "success", outputs: {} },
      install: { outcome: "success", outputs: {} },
      affected: { outcome: "success", outputs: { flag: "--affected" } },
      ...steps,
    },
    inputs,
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

const EXPRESSION = (body: string) => `\${{ ${body} }}`;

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

test("the pool bounds concurrency, reports in order and reports every failure", async () => {
  await assertProperty(
    "the pool bounds concurrency, reports in order and reports every failure",
    fc.asyncProperty(
      fc.array(
        fc.record({
          status: fc.constantFrom("selected", "skipped", "invalid"),
          fails: fc.boolean(),
          delay: fc.nat({ max: 3 }),
        }),
        { maxLength: 12 },
      ),
      fc.integer({ min: 1, max: 5 }),
      async (entries, concurrency) => {
        const planned: PlannedCheck[] = entries.map((entry, index) => {
          const pooled = check(`check ${index}`);
          if (entry.status === "selected") {
            return {
              check: pooled,
              status: "selected",
              env: {},
              continueOnError: false,
            };
          }
          return entry.status === "skipped"
            ? { check: pooled, status: "skipped" }
            : { check: pooled, status: "invalid", message: "bad" };
        });
        let running = 0;
        let peak = 0;
        const reported: number[] = [];
        const results = await runChecks({
          planned,
          concurrency,
          report: (index) => {
            reported.push(index);
          },
          launch: async (index): Promise<Launched> => {
            running += 1;
            peak = Math.max(peak, running);
            for (let tick = 0; tick < (entries[index]?.delay ?? 0); tick++) {
              await Promise.resolve();
            }
            running -= 1;
            return {
              exitCode: entries[index]?.fails === true ? 1 : 0,
              stopped: undefined,
              maxRssBytes: undefined,
            };
          },
        });
        expect(peak).toBeLessThanOrEqual(concurrency);
        expect(reported).toEqual(entries.map((_, index) => index));
        const expected = entries.map((entry): CheckResult["outcome"] => {
          if (entry.status === "skipped") {
            return "skipped";
          }
          return entry.status === "invalid" || entry.fails
            ? "failure"
            : "success";
        });
        expect(results.map(({ outcome }) => outcome)).toEqual(expected);
      },
    ),
  );
});

test("a selected check without a log reports typed no output", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-check-pool-no-log-"));
  const planned: PlannedCheck[] = [
    {
      check: check("fails before opening its log"),
      status: "selected",
      env: {},
      continueOnError: false,
    },
  ];
  let reportedLog: ReturnType<typeof readCheckLog> | undefined;
  try {
    await runChecks({
      planned,
      concurrency: 1,
      launch: async () => {
        throw new Error("launch failed");
      },
      report: (index) => {
        reportedLog = readCheckLog(directory, index);
      },
    });
    expect(reportedLog).toEqual({ type: "no-output", output: "" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a launched check runs as a bash step with its env, output and timeout", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-check-pool-"));
  try {
    const launch = processLauncher({
      root,
      directory,
      budgetMinutes: () => 1,
    });
    const passed = await launch(
      0,
      check("passes", { run: 'echo "out $POOL_VALUE"\necho err >&2\n' }),
      { POOL_VALUE: "set" },
    );
    expect(passed).toMatchObject({ exitCode: 0, stopped: undefined });
    expect(readFileSync(path.join(directory, "000.log"), "utf-8")).toBe(
      "out set\nerr\n",
    );
    // `-eo pipefail`, as for a `shell: bash` step.
    const failed = await launch(
      1,
      check("fails", { run: "false | true\necho unreachable\n" }),
      {},
    );
    expect(failed.exitCode).not.toBe(0);
    expect(readFileSync(path.join(directory, "001.log"), "utf-8")).toBe("");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const makeFifo = (directory: string, name: string) => {
  const fifo = path.join(directory, name);
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  return fifo;
};

type AdvanceWatchdog = (
  ms: number,
  cpuByPid?: ReadonlyMap<number, number>,
) => void;
type WatchedCheckOptions = {
  advance: (tick: AdvanceWatchdog) => void;
  budgetMinutes?: number;
};

const runWatchedCheck = async ({
  advance,
  budgetMinutes = 10,
}: WatchedCheckOptions) => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-check-pool-watch-"));
  const hold = makeFifo(directory, "hold.fifo");
  const ready = makeFifo(directory, "ready.fifo");
  const writer = openSync(hold, constants.O_RDWR);
  const readyReader = openSync(ready, constants.O_RDWR);
  const witness = Bun.spawn(
    [
      "bash",
      "-c",
      'read -r pid < "$1" && printf "%s\\n" "$pid"',
      "ready",
      ready,
    ],
    { stdout: "pipe", timeout: 4000 },
  );
  let now = 0;
  let cpu = new Map<number, number>();
  let sample: (() => void) | undefined;
  let cap: { callback: () => void; delayMs: number } | undefined;
  const stop = () => cap?.callback();
  const launch = processLauncher({
    root,
    directory,
    budgetMinutes: () => budgetMinutes,
    stuckAfterMs: 60_000,
    readCpu: () => cpu,
    clock: {
      now: () => now,
      repeat: (callback) => {
        sample = callback;
        return () => {
          sample = undefined;
        };
      },
      schedule: (callback, delayMs) => {
        cap = { callback, delayMs };
        return () => {
          cap = undefined;
        };
      },
    },
  });
  const launched = launch(
    0,
    check("watched", {
      run: [
        'exec 3< "$FIXTURE_HOLD_FIFO"',
        "read -r command <&3",
        "echo started",
        'printf "%s\n" "$$" > "$FIXTURE_READY_FIFO"',
        "read -r command <&3",
      ].join("\n"),
    }),
    { FIXTURE_HOLD_FIFO: hold, FIXTURE_READY_FIFO: ready },
  );
  try {
    // The launcher sampled its baseline before the shell may write its log.
    writeSync(writer, "start\n");
    const pid = (await new Response(witness.stdout).text()).trim();
    expect(await witness.exited).toBe(0);
    expect(pid).toMatch(/^[1-9]\d*$/u);
    advance((ms, cpuByPid = cpu) => {
      now += ms;
      cpu = new Map(cpuByPid);
      sample?.();
      if (cap !== undefined && now >= cap.delayMs) {
        cap.callback();
      }
    });
    writeSync(writer, "finish\n");
    return {
      launched: await launched,
      log: readFileSync(path.join(directory, "000.log"), "utf-8"),
      pid,
    };
  } finally {
    stop();
    closeSync(writer);
    try {
      await launched;
    } finally {
      closeSync(readyReader);
      rmSync(directory, { recursive: true, force: true });
    }
  }
};

test("a check that writes output at the idle boundary is never stopped", async () => {
  const { launched } = await runWatchedCheck({
    advance: (tick) => {
      tick(60_000);
      tick(30_000);
    },
  });
  expect(launched).toMatchObject({ exitCode: 0, stopped: undefined });
});

test("progress compares each process, so a finished busy child hides nothing", () => {
  const sample = (outputBytes: number, cpu: [number, number][]) => ({
    outputBytes,
    cpuByPid: new Map(cpu),
  });
  // A heavy child (pid 11, 300 s) exited; a lighter one (pid 12) works on.
  expect(
    madeProgress(
      sample(10, [
        [10, 1],
        [11, 300],
      ]),
      sample(10, [
        [10, 1],
        [12, 2],
      ]),
    ),
  ).toBe(true);
  expect(
    madeProgress(
      sample(10, [
        [10, 1],
        [12, 2],
      ]),
      sample(10, [
        [10, 1],
        [12, 3],
      ]),
    ),
  ).toBe(true);
  expect(madeProgress(sample(10, [[10, 1]]), sample(11, [[10, 1]]))).toBe(true);
  // Nothing grew, and a new process that has used no CPU is no work.
  expect(
    madeProgress(
      sample(10, [
        [10, 1],
        [11, 300],
      ]),
      sample(10, [
        [10, 1],
        [13, 0],
      ]),
    ),
  ).toBe(false);
});

test("advancing CPU keeps a check alive after a heavier child leaves", async () => {
  const { launched } = await runWatchedCheck({
    advance: (tick) => {
      tick(0); // Sample the shell's startup output before checking CPU progress.
      tick(60_000, new Map([[10, 300]]));
      tick(60_000, new Map([[11, 1]]));
      tick(60_000, new Map([[11, 2]]));
    },
  });
  expect(launched).toMatchObject({ exitCode: 0, stopped: undefined });
});

test("a silent, idle check is stopped as stuck with its process tree", async () => {
  const { launched, log, pid } = await runWatchedCheck({
    advance: (tick) => {
      tick(30_000);
      tick(60_000);
    },
  });
  expect(launched.stopped).toEqual({ reason: "stuck", idleMinutes: 1 });
  expect(launched.exitCode).not.toBe(0);
  expect(log).toStartWith("started\n");
  expect(log).toContain(
    "error: stuck: no output and no CPU progress for 1 min; its processes when stopped:",
  );
  expect(log).toMatch(/^\s*PID\s+PPID\s+PGID/mu);
  expect(log).toMatch(new RegExp(`^\\s*${pid}\\s`, "mu"));
});

test("a check that keeps progressing still stops at its budget", async () => {
  const { launched, log } = await runWatchedCheck({
    budgetMinutes: 2,
    advance: (tick) => {
      tick(60_000);
      tick(60_000, new Map([[10, 1]]));
    },
  });
  expect(launched.stopped).toEqual({
    reason: "over-budget",
    budgetMinutes: 2,
  });
  expect(log).toContain("error: over budget: still running after 2 min");
});

test("a stopped check reports its stop as the failure cause", () => {
  const detail = stopDetail({ reason: "stuck", idleMinutes: 10 });
  expect(
    failedCheckCause({ detail }, "(fail) earlier test\nerror: unrelated\n"),
  ).toBe("stuck: no output and no CPU progress for 10 min");
});

test("a /proc stat line counts own and reaped children's CPU", () => {
  // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt
  // cmajflt utime stime cutime cstime ...
  const stat =
    "4242 (bun test (x) y) S 4200 4100 4100 0 -1 4194304 10 0 0 0 150 50 700 100 20 0 1 0";
  expect(procStatRow(stat)).toEqual({
    pid: 4242,
    ppid: 4200,
    pgid: 4100,
    cpu: 1000,
  });
  expect(procStatRow("garbage")).toBeUndefined();
});

test("ps CPU times parse on Linux and macOS", () => {
  expect(psSeconds("00:01:05")).toBe(65);
  expect(psSeconds("1-02:00:00")).toBe(93_600);
  expect(psSeconds("0:00.50")).toBe(0.5);
  expect(psSeconds("12:03.25")).toBeCloseTo(723.25);
});

test("a check's process tree follows descendants that left its group", () => {
  const row = (pid: number, ppid: number, pgid: number) => ({
    pid,
    ppid,
    pgid,
    cpu: 0,
  });
  const rows = [
    row(10, 1, 10),
    row(11, 10, 10),
    // Started its own session, then forked.
    row(12, 11, 12),
    row(13, 12, 12),
    // Reparented to init but still in the check's group.
    row(14, 1, 10),
    row(20, 1, 20),
    row(21, 20, 20),
  ];
  expect(processTree(rows, 10).map(({ pid }) => pid)).toEqual([
    10, 11, 12, 13, 14,
  ]);
});

test("a declared timeout-minutes only ever lowers a check's budget", () => {
  const budgets = {
    "ci-checks-policy": {},
    "ci-checks-rest": { Check: { minutes: 12, samples: 3, peakRssMiB: 100 } },
    "code-quality-web-rest": {},
  };
  const effective = (timeoutMinutes: number | undefined) =>
    effectiveBudgetMinutes(budgets, "ci-checks-rest", {
      name: "Check",
      timeoutMinutes,
    });
  expect(effective(undefined)).toBe(12);
  expect(effective(1)).toBe(1);
  expect(effective(40)).toBe(12);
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

test("a budget without a measured peak fails only its own check", () => {
  const budgets = (budget: Record<string, number>) =>
    JSON.stringify({
      "ci-checks-policy": {},
      "ci-checks-rest": { Lint: budget },
      "code-quality-web-rest": {},
    });
  const unmeasured = parseCheckBudgets(budgets({ minutes: 5, samples: 0 }));
  expect(checkBudgetMinutes(unmeasured, "ci-checks-rest", "Lint")).toBe(5);
  expect(() => checkPeakRssMiB(unmeasured, "ci-checks-rest", "Lint")).toThrow(
    "Lint: no measured peak memory",
  );
  expect(() =>
    parseCheckBudgets(budgets({ minutes: 5, samples: 0, peakRssMiB: 0 })),
  ).toThrow("invalid budget: Lint");
  expect(
    checkPeakRssMiB(
      parseCheckBudgets(budgets({ minutes: 5, samples: 0, peakRssMiB: 512 })),
      "ci-checks-rest",
      "Lint",
    ),
  ).toBe(512);
});

test("a cgroup limit below the host's memory is the runner's memory", () => {
  expect(runnerMemoryBytes(16, 8)).toBe(8);
  expect(runnerMemoryBytes(16, 32)).toBe(16);
  expect(runnerMemoryBytes(16, 0)).toBe(16);
  expect(runnerMemoryBytes(16, undefined)).toBe(16);
});

test("the memory budget keeps 15 % of the runner, at least 2 GiB", () => {
  const gib = 1_073_741_824;
  // A 16 GiB runner: 16384 - 2458.
  expect(memoryBudgetMiB(16 * gib)).toBe(13_926);
  // A small runner keeps the 2 GiB floor.
  expect(memoryBudgetMiB(4 * gib)).toBe(2048);
  expect(memoryBudgetMiB(gib)).toBe(1);
});

/** Run checks with memory admission; record the peaks in flight at each start. */
const admitted = async (
  peaks: readonly number[],
  concurrency: number,
  budgetMiB: number,
) => {
  const planned: PlannedCheck[] = peaks.map((_, index) => ({
    check: check(`check ${index}`),
    status: "selected",
    env: {},
    continueOnError: false,
  }));
  const inFlight = new Set<number>();
  const starts: { index: number; inFlight: number[] }[] = [];
  const order: number[] = [];
  const results = await runChecks({
    planned,
    concurrency,
    memory: {
      budgetMiB,
      peakMiB: (pooled) => peaks[Number(pooled.name.slice(6))] ?? 0,
    },
    report: (index) => {
      order.push(index);
    },
    launch: async (index): Promise<Launched> => {
      inFlight.add(index);
      starts.push({ index, inFlight: [...inFlight] });
      for (let tick = 0; tick < (index % 3) + 1; tick++) {
        await Promise.resolve();
      }
      inFlight.delete(index);
      return { exitCode: 0, stopped: undefined, maxRssBytes: undefined };
    },
  });
  return { results, starts, order };
};

test("memory admission keeps checks in flight within the budget", async () => {
  await assertProperty(
    "memory admission keeps checks in flight within the budget",
    fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 6000 }), { maxLength: 12 }),
      fc.integer({ min: 1, max: 5 }),
      fc.integer({ min: 1000, max: 8000 }),
      async (peaks, concurrency, budgetMiB) => {
        const { results, starts, order } = await admitted(
          peaks,
          concurrency,
          budgetMiB,
        );
        expect(results.map(({ outcome }) => outcome)).toEqual(
          peaks.map(() => "success"),
        );
        expect(order).toEqual(peaks.map((_, index) => index));
        for (const { inFlight } of starts) {
          expect(inFlight.length).toBeLessThanOrEqual(concurrency);
          const sum = inFlight.reduce(
            (total, index) => total + (peaks[index] ?? 0),
            0,
          );
          // Only a check alone may exceed the budget.
          if (inFlight.length > 1) {
            expect(sum).toBeLessThanOrEqual(budgetMiB);
          }
        }
      },
    ),
  );
});

test("the code-quality legs never run together on a 16 GiB runner, and light checks fill around them", async () => {
  // Peaks measured in a passing full run of code-quality-web-rest: Code
  // quality (web), Result consumption (web), Code quality (rest), Query cache
  // types, Database awaits in loops. Together the two legs exceed the runner.
  const peaks = [11_960, 922, 5720, 1006, 1874];
  const { starts } = await admitted(
    peaks,
    3,
    memoryBudgetMiB(16 * 1_073_741_824),
  );
  for (const { inFlight } of starts) {
    expect(inFlight.includes(0) && inFlight.includes(2)).toBe(false);
  }
  // The web leg starts first and a light check runs beside it.
  expect(starts[0]?.index).toBe(0);
  expect(starts[1]).toEqual({ index: 1, inFlight: [0, 1] });
});

test("a check above the whole budget runs alone", async () => {
  const { starts } = await admitted([500, 9000, 500], 3, 4000);
  const alone = starts.find(({ index }) => index === 1);
  expect(alone?.inFlight).toEqual([1]);
});

test("a check without a measured peak fails on its own before it runs", async () => {
  const launched: string[] = [];
  const results = await runChecks({
    planned: [
      {
        check: check("unmeasured"),
        status: "selected",
        env: {},
        continueOnError: false,
      },
      {
        check: check("measured"),
        status: "selected",
        env: {},
        continueOnError: false,
      },
    ],
    concurrency: 2,
    memory: {
      budgetMiB: 4000,
      peakMiB: (pooled) =>
        pooled.name === "measured"
          ? 100
          : checkPeakRssMiB(
              readCheckBudgets(root),
              "ci-checks-rest",
              pooled.name,
            ),
    },
    report: () => undefined,
    launch: async (index): Promise<Launched> => {
      launched.push(String(index));
      return { exitCode: 0, stopped: undefined, maxRssBytes: undefined };
    },
  });
  expect(launched).toEqual(["1"]);
  expect(results[0]).toMatchObject({ outcome: "failure" });
  expect(results[0]?.detail).toContain("unmeasured: no budget");
  expect(results[1]).toMatchObject({ outcome: "success" });
});

test("a peak a quarter above the measured one asks for a budget refresh", () => {
  const mib = 1_048_576;
  expect(
    peakAboveDeclared({ name: "Lint", maxRssBytes: 1250 * mib }, 1000),
  ).toBeUndefined();
  expect(
    peakAboveDeclared({ name: "Lint", maxRssBytes: 1251 * mib }, 1000),
  ).toBe(
    "Peak memory of Lint: 1251 MiB, above its measured 1000 MiB; run bun scripts/ci-check-budgets.ts refresh",
  );
  expect(
    peakAboveDeclared({ name: "Lint", maxRssBytes: undefined }, 1000),
  ).toBeUndefined();
});

// The lifetime pipe stays open while the child blocks. EOF while the hold
// pipe is still open proves the pool killed the child, even if it is a zombie.
const blockedFixtureChild = (setup = "") => `perl -MPOSIX -e '
  ${setup}
  open my $lifetime, ">", $ENV{FIXTURE_LIFETIME_FIFO} or die $!;
  $lifetime->autoflush(1);
  print {$lifetime} "$$\\n";
  open my $hold, "<", $ENV{FIXTURE_HOLD_FIFO} or die $!;
  open my $ready, ">", $ENV{FIXTURE_READY_FIFO} or die $!;
  print {$ready} "ready\\n";
  close $ready;
  <$hold>;
' &\nwait`;

const readPoolOutput = async (
  stdout: ReadableStream<Uint8Array>,
  onOutput: (output: string) => void | Promise<void>,
) => {
  let output = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of stdout) {
    output += decoder.decode(chunk, { stream: true });
    await onOutput(output);
  }
  return output + decoder.decode();
};

// timeout: The signal fixture has a 10 s child watchdog; allow its forced
// cleanup to finish before the outer test can terminate.
test("cancellation retains bounded running and buffered failure diagnostics and stops children", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-check-pool-cancel-"));
  const scripts = path.join(directory, "scripts");
  const registry = path.join(directory, ".github/ci-checks");
  mkdirSync(scripts);
  mkdirSync(registry, { recursive: true });
  for (const file of [
    "ci-check-pool.ts",
    "ci-check-pool-registry.ts",
    "github-expression.ts",
  ]) {
    copyFileSync(path.join(root, "scripts", file), path.join(scripts, file));
  }
  const ready = makeFifo(directory, "ready.fifo");
  const hold = makeFifo(directory, "hold.fifo");
  const lifetime = makeFifo(directory, "lifetime.fifo");
  writeFileSync(path.join(directory, "needs.json"), "{}");
  writeFileSync(
    path.join(registry, "ci-checks-rest.yml"),
    Bun.YAML.stringify({
      checks: [
        {
          name: "Blocked first",
          run: [
            `printf '%s\\n' discarded-prefix '${"x".repeat(20 * 1024)}' 'Checking fixture-generator'`,
            blockedFixtureChild(),
          ].join("\n"),
          env: {
            FIXTURE_HOLD_FIFO: hold,
            FIXTURE_READY_FIFO: ready,
            FIXTURE_LIFETIME_FIFO: lifetime,
          },
        },
        {
          name: "Buffered failure",
          run: 'read -r ready < "$FIXTURE_READY_FIFO"\necho "::error::buffered fixture failure"\nexit 1',
          env: { FIXTURE_READY_FIFO: ready },
        },
        ...Array.from({ length: 9 }, (_, index) => ({
          name: `Buffered log ${index}`,
          // Long lines: the 40-line tail still reaches the byte limits.
          run: `printf '%s\\n' '${`${index % 2 === 0 ? "x".repeat(1024) : "é🙂".repeat(400)}\n`.repeat(20)}'`,
        })),
        {
          name: "Later check",
          run: 'read -r ready < "$FIXTURE_HOLD_FIFO"',
          env: { FIXTURE_HOLD_FIFO: hold },
        },
      ].map((entry) => ({ ...entry, if: "true" })),
    }),
  );
  const names = [
    "Blocked first",
    "Buffered failure",
    ...Array.from({ length: 9 }, (_, index) => `Buffered log ${index}`),
    "Later check",
  ];
  writeFileSync(
    path.join(registry, "budgets.json"),
    JSON.stringify({
      "ci-checks-policy": {},
      "ci-checks-rest": Object.fromEntries(
        names.map((name) => [
          name,
          { minutes: 30, samples: 0, peakRssMiB: 100 },
        ]),
      ),
      "code-quality-web-rest": {},
    }),
  );
  const holdWriter = openSync(hold, constants.O_RDWR);
  const observer = Bun.spawn(["cat", lifetime], {
    stdout: "pipe",
    timeout: 10_000,
  });
  const childPid = new Response(observer.stdout).text();
  const child = Bun.spawn(
    [
      process.execPath,
      path.join(scripts, "ci-check-pool.ts"),
      "run",
      "ci-checks-rest",
    ],
    {
      cwd: directory,
      env: {
        PATH: process.env["PATH"] ?? "",
        RUNNER_TEMP: directory,
        CI_CHECK_POOL_CONCURRENCY: "2",
        CI_CHECK_POOL_NEEDS_FILE: path.join(directory, "needs.json"),
        CI_CHECK_POOL_STEPS: "{}",
        CI_CHECK_POOL_INPUTS: "{}",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
      killSignal: "SIGKILL",
    },
  );
  const stderr = new Response(child.stderr).text();
  let status: "waiting" | "signalled" = "waiting";
  try {
    const output = await readPoolOutput(child.stdout, (current) => {
      if (
        status === "waiting" &&
        current.includes("Starting check: Later check")
      ) {
        // The FIFO proves the first log was written; worker reuse proves the
        // second check settled, while registry ordering still holds its log.
        expect(current).not.toContain("::group::Buffered failure");
        child.kill("SIGTERM");
        status = "signalled";
      }
    });
    expect(await stderr).toBe("");
    expect(output).toContain("Starting check: Later check");
    expect(await child.exited).toBe(130);
    expect(output).toContain("::group::Processes of running checks");
    expect(output).toContain("Received SIGTERM: stopping the check pool.");
    expect(output).toMatch(/^Still running: Blocked first \(\d+\.\d s\)$/mu);
    expect(output).toMatch(
      /Interrupted check: Blocked first \(running for \d+\.\d s\)/u,
    );
    // A check that ended prints its live line before registry order allows
    // its log.
    expect(output).toMatch(
      /^Finished check: Buffered failure \(failure: exit code 1, \d+\.\ds\)$/mu,
    );
    expect(output).toContain("| Checking fixture-generator");
    expect(output).toContain("Interrupted check: Buffered failure (completed)");
    expect(output).toContain("| ::error::buffered fixture failure");
    expect(output).not.toContain("discarded-prefix");
    expect(output).not.toMatch(/^::error::buffered fixture failure$/mu);
    expect(output).toContain(
      "Log tail omitted: cancellation output limit reached.",
    );
    const diagnostics = output.slice(
      output.indexOf("::group::Interrupted check:"),
    );
    expect(diagnostics).toContain("é🙂");
    expect(diagnostics).toContain("�");
    expect(Buffer.byteLength(diagnostics)).toBeLessThanOrEqual(64 * 1024);
    expect([...diagnostics.matchAll(/^::group::/gmu)]).toHaveLength(
      [...diagnostics.matchAll(/^::endgroup::$/gmu)].length,
    );
    expect(await observer.exited).toBe(0);
    const pid = (await childPid).trim();
    expect(pid).toMatch(/^[1-9]\d*$/u);
    expect(output).toMatch(new RegExp(`^\\s*${pid}\\s`, "mu"));
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
    }
    closeSync(holdWriter);
    observer.kill();
    await Promise.all([child.exited, observer.exited, childPid]);
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);

test("the live line names each check's outcome and time as it ends", () => {
  const base = {
    id: undefined,
    continuedOnError: false,
    seconds: 12.345,
    maxRssBytes: undefined,
  };
  expect(
    finishedCheckLine({
      ...base,
      name: "Lint",
      outcome: "success",
      detail: "passed",
    }),
  ).toBe("Finished check: Lint (success, 12.3s)");
  expect(
    finishedCheckLine({
      ...base,
      name: "Lint",
      outcome: "failure",
      continuedOnError: true,
      detail: "exit code 2",
    }),
  ).toBe(
    "Finished check: Lint (failure (continue-on-error): exit code 2, 12.3s)",
  );
  expect(
    stillRunningLines(
      new Map([
        [0, { name: "Done", status: "completed" as const, started: 0 }],
        [1, { name: "Hung", status: "running" as const, started: 1000 }],
      ]),
      62_500,
    ),
  ).toEqual(["Still running: Hung (61.5 s)"]);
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

test("the job starts when the runner's worker process for it does", () => {
  const now = 1_000_000;
  const row = (
    pid: number,
    ppid: number,
    elapsed: number,
    command: string,
  ) => ({
    pid,
    ppid,
    elapsed,
    command,
  });
  const rows = [
    row(1, 0, 9000, "/sbin/init"),
    row(50, 1, 4000, "/home/runner/runners/2.330.0/bin/Runner.Listener"),
    row(60, 50, 300, "/home/runner/runners/2.330.0/bin/Runner.Worker"),
    row(70, 60, 30, "/bin/bash"),
    row(80, 70, 5, "bun"),
    // Another job's worker is no ancestor.
    row(90, 50, 1000, "Runner.Worker"),
  ];
  expect(runnerWorkerStartedAt(rows, 80, now)).toBe(now - 300_000);
  // Outside a runner there is no worker to read.
  expect(runnerWorkerStartedAt(rows.slice(0, 2), 50, now)).toBeUndefined();
  expect(runnerWorkerStartedAt([row(5, 5, 1, "loop")], 5, now)).toBeUndefined();
});

test("the deadline counts from the job's start and falls back to the pool's start only later", () => {
  const minute = 60_000;
  const pool = 100 * minute;
  // An observed start marks the job's start.
  expect(
    jobStartedAt({
      observedStart: pool - 2 * minute,
      poolStartedAt: pool,
      timeoutMinutes: 40,
    }),
  ).toBe(pool - 2 * minute);
  // A time the job cannot have started at never moves the deadline earlier.
  for (const observedStart of [undefined, pool + minute, pool - 41 * minute]) {
    expect(
      jobStartedAt({ observedStart, poolStartedAt: pool, timeoutMinutes: 40 }),
    ).toBe(pool);
  }
  expect(poolDeadline(pool, 40)).toBe(
    pool + (40 - POOL_DEADLINE_MARGIN_MINUTES) * minute,
  );
});

// timeout: The pool fixture has a 15 s child watchdog; allow time for cleanup.
test("the pool stops before its job's timeout and names the check still running", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-check-pool-deadline-"));
  const scripts = path.join(directory, "scripts");
  mkdirSync(scripts);
  mkdirSync(path.join(directory, ".github/ci-checks"), { recursive: true });
  mkdirSync(path.join(directory, ".github/workflows"), { recursive: true });
  for (const file of [
    "ci-check-pool.ts",
    "ci-check-pool-registry.ts",
    "github-expression.ts",
  ]) {
    copyFileSync(path.join(root, "scripts", file), path.join(scripts, file));
  }
  const ready = makeFifo(directory, "ready.fifo");
  const hold = makeFifo(directory, "hold.fifo");
  const lifetime = makeFifo(directory, "lifetime.fifo");
  // The deadline is read from the job's own timeout-minutes.
  writeFileSync(
    path.join(directory, ".github/workflows/ci.yml"),
    Bun.YAML.stringify({
      jobs: {
        "ci-checks-rest": {
          "timeout-minutes": POOL_DEADLINE_MARGIN_MINUTES + 1,
          steps: [],
        },
      },
    }),
  );
  writeFileSync(
    path.join(directory, ".github/ci-checks/ci-checks-rest.yml"),
    Bun.YAML.stringify({
      checks: [
        {
          name: "Hung check",
          // A child in its own session leaves the check's process group.
          run: blockedFixtureChild(`
            POSIX::setsid() >= 0 or die $!;
            STDOUT->autoflush(1);
            print map { "hung line $_\\n" } (1..50);
          `),
          env: {
            FIXTURE_HOLD_FIFO: hold,
            FIXTURE_READY_FIFO: ready,
            FIXTURE_LIFETIME_FIFO: lifetime,
          },
        },
        {
          name: "Quick check",
          run: 'read -r ready < "$FIXTURE_READY_FIFO"\necho quick',
          env: { FIXTURE_READY_FIFO: ready },
        },
      ].map((entry) => ({ ...entry, if: "true" })),
    }),
  );
  writeFileSync(
    path.join(directory, ".github/ci-checks/budgets.json"),
    JSON.stringify({
      "ci-checks-policy": {},
      "ci-checks-rest": {
        "Hung check": { minutes: 10, samples: 0, peakRssMiB: 100 },
        "Quick check": { minutes: 10, samples: 0, peakRssMiB: 100 },
      },
      "code-quality-web-rest": {},
    }),
  );
  writeFileSync(path.join(directory, "needs.json"), "{}");
  const jobStart = Date.UTC(2026, 0, 1);
  // Advance the deadline only after the parent sees the quick check finish.
  const driver = path.join(scripts, "deadline-driver.ts");
  writeFileSync(
    driver,
    `import { runCheckPool } from "./ci-check-pool";
let expire: (() => void) | undefined;
await Promise.all([
  runCheckPool({
    now: () => ${jobStart + 30_000},
    schedule(callback, delayMs) {
      if (delayMs !== 30_000) throw new Error(\`unexpected deadline delay: \${delayMs}\`);
      expire = callback;
      return () => { expire = undefined; };
    },
  }),
  new Response(Bun.stdin.stream()).text().then((command) => {
    if (command !== "expire\\n" || expire === undefined) throw new Error("deadline was not armed");
    expire();
  }),
]);
`,
  );
  const holdWriter = openSync(hold, constants.O_RDWR);
  const observer = Bun.spawn(["cat", lifetime], {
    stdout: "pipe",
    timeout: 15_000,
  });
  const detachedPid = new Response(observer.stdout).text();
  const child = Bun.spawn([process.execPath, driver, "run", "ci-checks-rest"], {
    cwd: directory,
    env: {
      PATH: process.env["PATH"] ?? "",
      RUNNER_TEMP: directory,
      GITHUB_JOB: "ci-checks-rest",
      CI_CHECK_POOL_JOB_STARTED_AT: String(jobStart),
      CI_CHECK_POOL_CONCURRENCY: "2",
      CI_CHECK_POOL_NEEDS_FILE: path.join(directory, "needs.json"),
      CI_CHECK_POOL_STEPS: "{}",
      CI_CHECK_POOL_INPUTS: "{}",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  const stderr = new Response(child.stderr).text();
  let status: "waiting" | "triggered" = "waiting";
  try {
    const output = await readPoolOutput(child.stdout, async (current) => {
      if (
        status === "waiting" &&
        current.includes("Finished check: Quick check (success, ")
      ) {
        await child.stdin.write("expire\n");
        await child.stdin.end();
        status = "triggered";
      }
    });
    expect(await stderr).toBe("");
    expect(await child.exited).toBe(1);
    expect(output).toContain(
      "Check pool deadline: 2026-01-01T00:01:00.000Z (job timeout-minutes 4 less 3)",
    );
    expect(output).toMatch(/^Finished check: Quick check \(success, /mu);
    expect(output).toContain(
      "::error title=Check pool deadline::The check pool stopped 3 min before the timeout-minutes (4) of job ci-checks-rest in .github/workflows/ci.yml.",
    );
    expect(output).toMatch(
      /^FAILED check: Hung check -- still running after \d+\.\d s at the check pool deadline$/mu,
    );
    expect(output).toMatch(/^Still running: Hung check \(\d+\.\d s\)$/mu);
    expect(output).not.toContain("Still running: Quick check");
    expect(output).toMatch(
      /Interrupted check: Hung check \(running for \d+\.\d s\)/u,
    );
    // The last 40 lines of the hung check's output.
    expect(output).toMatch(/^\| hung line 50$/mu);
    expect(output).toMatch(/^\| hung line 11$/mu);
    expect(output).not.toMatch(/^\| hung line 10$/mu);
    expect(output).not.toContain("| Check | Result |");
    expect(await observer.exited).toBe(0);
    const detached = (await detachedPid).trim();
    expect(detached).toMatch(/^[1-9]\d*$/u);
    expect(output).toMatch(new RegExp(`^\\s*${detached}\\s`, "mu"));
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    closeSync(holdWriter);
    observer.kill();
    await Promise.all([child.exited, observer.exited, detachedPid]);
    rmSync(directory, { recursive: true, force: true });
  }
}, 25_000);

test("a check that fails before it writes a log reports its own error", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-check-pool-unlogged-"));
  const scripts = path.join(directory, "scripts");
  mkdirSync(scripts);
  mkdirSync(path.join(directory, ".github/ci-checks"), { recursive: true });
  mkdirSync(path.join(directory, ".github/workflows"), { recursive: true });
  for (const file of [
    "ci-check-pool.ts",
    "ci-check-pool-registry.ts",
    "github-expression.ts",
  ]) {
    copyFileSync(path.join(root, "scripts", file), path.join(scripts, file));
  }
  writeFileSync(
    path.join(directory, ".github/workflows/ci.yml"),
    Bun.YAML.stringify({
      jobs: { "ci-checks-rest": { "timeout-minutes": 60, steps: [] } },
    }),
  );
  writeFileSync(
    path.join(directory, ".github/ci-checks/ci-checks-rest.yml"),
    Bun.YAML.stringify({
      checks: [
        { name: "Unbudgeted check", run: "echo unreachable" },
        { name: "Quick check", run: "echo quick" },
      ].map((entry) => ({ ...entry, if: "true" })),
    }),
  );
  // The first check has no budget, so its launch throws before its log exists.
  writeFileSync(
    path.join(directory, ".github/ci-checks/budgets.json"),
    JSON.stringify({
      "ci-checks-policy": {},
      "ci-checks-rest": {
        "Quick check": { minutes: 10, samples: 0, peakRssMiB: 100 },
      },
      "code-quality-web-rest": {},
    }),
  );
  writeFileSync(path.join(directory, "needs.json"), "{}");
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(scripts, "ci-check-pool.ts"),
        "run",
        "ci-checks-rest",
      ],
      {
        cwd: directory,
        env: {
          PATH: process.env["PATH"] ?? "",
          RUNNER_TEMP: directory,
          GITHUB_JOB: "ci-checks-rest",
          CI_CHECK_POOL_JOB_STARTED_AT: String(Date.now()),
          CI_CHECK_POOL_CONCURRENCY: "2",
          CI_CHECK_POOL_NEEDS_FILE: path.join(directory, "needs.json"),
          CI_CHECK_POOL_STEPS: "{}",
          CI_CHECK_POOL_INPUTS: "{}",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [output, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const cause =
      "Unbudgeted check: no budget in .github/ci-checks/budgets.json; run bun scripts/ci-check-budgets.ts refresh";
    expect(stderr).toBe("");
    expect(exitCode).toBe(1);
    expect(output).toContain(`FAILED check: Unbudgeted check -- ${cause}`);
    expect(output).toMatch(/^::group::Unbudgeted check: FAILED in /mu);
    expect(output).toContain(`\nerror: ${cause}\n::endgroup::`);
    expect(output).toContain("Quick check: passed");
    expect(output).toContain("quick");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("flattening steps that already carry their pooled checks adds none", () => {
  for (const job of CHECK_POOL_JOBS) {
    const steps = workflowJobSteps(workflow, job);
    expect(flattenWorkflowSteps(steps).map(({ name }) => name)).toEqual(
      steps.map(({ name }) => name),
    );
  }
});

test("the summary table keeps one row per check whatever a failure says", () => {
  const table = summaryTable([
    {
      name: "A | B",
      id: undefined,
      outcome: "failure",
      continuedOnError: false,
      detail: "exit code 1\nsee a|b \\ c",
      seconds: 1.25,
      maxRssBytes: 2 * 1_048_576,
    },
    {
      name: "C",
      id: undefined,
      outcome: "skipped",
      continuedOnError: false,
      detail: "condition false",
      seconds: 0,
      maxRssBytes: undefined,
    },
  ]).split("\n");
  expect(table).toHaveLength(4);
  expect(table[2]).toBe(
    String.raw`| A \| B | failure: exit code 1 see a\|b \\ c | 1.3 | 2 |`,
  );
  expect(table[3]).toBe("| C | skipped |  |  |");
});

test("continue-on-error lets a failed check pass the pool only when it holds", async () => {
  const queue = context("merge_group", "");
  const pr = context("pull_request", "");
  const lenient = EXPRESSION("github.event_name == 'merge_group'");
  const run = async (declared: PoolCheck["continueOnError"], at = queue) =>
    runChecks({
      planned: planChecks([check("fails", { continueOnError: declared })], at),
      concurrency: 1,
      report: () => undefined,
      launch: async (): Promise<Launched> => ({
        exitCode: 1,
        stopped: undefined,
        maxRssBytes: undefined,
      }),
    });
  const continued = await run(lenient);
  expect(continued[0]).toMatchObject({
    outcome: "failure",
    continuedOnError: true,
  });
  expect(blockingFailures(continued)).toEqual([]);
  expect(blockingFailures(await run(true))).toEqual([]);
  // False, absent, or an expression that does not hold: the failure blocks.
  for (const results of [
    await run(lenient, pr),
    await run(false),
    await run(undefined),
  ]) {
    expect(results[0]?.continuedOnError).toBe(false);
    expect(blockingFailures(results)).toHaveLength(1);
  }
});

test("an undecidable continue-on-error fails closed", async () => {
  const queue = context("merge_group", "");
  // `failure()` is a status function the pool cannot decide.
  const unknown = EXPRESSION("failure()");
  expect(continueOnErrorHolds(unknown, queue)).toBe(false);
  expect(continueOnErrorHolds(EXPRESSION("("), queue)).toBe(false);
  const results = await runChecks({
    planned: planChecks([check("fails", { continueOnError: unknown })], queue),
    concurrency: 1,
    report: () => undefined,
    launch: async (): Promise<Launched> => ({
      exitCode: 1,
      stopped: undefined,
      maxRssBytes: undefined,
    }),
  });
  expect(blockingFailures(results)).toHaveLength(1);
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

test("only a failed check's own error commands reach the job log", () => {
  const output = [
    "::error::Release history includes a fixture pull request",
    "::error file=a.ts,line=1::Expected refusal",
    "  ::error::already indented",
    "::warning::advisory note",
    "::group::scripts/a.test.ts:",
    "(pass) a [0.10ms]",
    "  ::endgroup::",
    "##[group]rendered",
    "##[endgroup]",
    "ok",
  ].join("\n");
  // The runner trims leading whitespace before it reads a command, so only a
  // removed command or a non-blank prefix is inert.
  const flat = ["scripts/a.test.ts:", "(pass) a [0.10ms]", "rendered", "ok"];
  const neutralized = [
    "| ::error::Release history includes a fixture pull request",
    "| ::error file=a.ts,line=1::Expected refusal",
    "|   ::error::already indented",
    "::warning::advisory note",
    ...flat,
  ].join("\n");
  for (const outcome of ["success", "skipped"] as const) {
    const text = checkLogText(output, outcome);
    expect(text).toBe(neutralized);
    for (const line of text.split("\n")) {
      expect(line.trimStart()).not.toMatch(
        /^(?:::(?:error|group|endgroup)\b|##\[)/u,
      );
    }
  }
  expect(checkLogText(output, "failure")).toBe(
    [
      "::error::Release history includes a fixture pull request",
      "::error file=a.ts,line=1::Expected refusal",
      "  ::error::already indented",
      "::warning::advisory note",
      ...flat,
    ].join("\n"),
  );
});

test("the pool run admits checks by the peaks in its budgets file", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-check-pool-memory-"));
  const scripts = path.join(directory, "scripts");
  mkdirSync(scripts);
  mkdirSync(path.join(directory, ".github/ci-checks"), { recursive: true });
  mkdirSync(path.join(directory, ".github/workflows"), { recursive: true });
  for (const file of [
    "ci-check-pool.ts",
    "ci-check-pool-registry.ts",
    "github-expression.ts",
  ]) {
    copyFileSync(path.join(root, "scripts", file), path.join(scripts, file));
  }
  writeFileSync(
    path.join(directory, ".github/workflows/ci.yml"),
    Bun.YAML.stringify({
      jobs: { "ci-checks-rest": { "timeout-minutes": 60, steps: [] } },
    }),
  );
  writeFileSync(
    path.join(directory, ".github/ci-checks/ci-checks-rest.yml"),
    Bun.YAML.stringify({
      checks: [
        { name: "Heavy check", run: "echo heavy" },
        { name: "Light check", run: "echo light" },
      ].map((entry) => ({ ...entry, if: "true" })),
    }),
  );
  // The heavy check exceeds any runner, so it runs alone; the light one
  // declares less than any process uses, so its peak asks for a refresh.
  writeFileSync(
    path.join(directory, ".github/ci-checks/budgets.json"),
    JSON.stringify({
      "ci-checks-policy": {},
      "ci-checks-rest": {
        "Heavy check": { minutes: 10, samples: 0, peakRssMiB: 100_000_000 },
        "Light check": { minutes: 10, samples: 0, peakRssMiB: 1 },
      },
      "code-quality-web-rest": {},
    }),
  );
  writeFileSync(path.join(directory, "needs.json"), "{}");
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(scripts, "ci-check-pool.ts"),
        "run",
        "ci-checks-rest",
      ],
      {
        cwd: directory,
        env: {
          PATH: process.env["PATH"] ?? "",
          RUNNER_TEMP: directory,
          GITHUB_JOB: "ci-checks-rest",
          CI_CHECK_POOL_JOB_STARTED_AT: String(Date.now()),
          CI_CHECK_POOL_CONCURRENCY: "2",
          CI_CHECK_POOL_NEEDS_FILE: path.join(directory, "needs.json"),
          CI_CHECK_POOL_STEPS: "{}",
          CI_CHECK_POOL_INPUTS: "{}",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [output, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(output).toMatch(/running 2 at a time within \d+ of \d+ MiB/u);
    // Two slots, yet the light check starts only after the heavy one ended.
    const heavyFinished = output.indexOf("Finished check: Heavy check");
    const lightStarted = output.indexOf("Starting check: Light check");
    expect(heavyFinished).toBeGreaterThan(-1);
    expect(lightStarted).toBeGreaterThan(heavyFinished);
    expect(output).toMatch(
      /^Peak memory of Light check: \d+ MiB, above its measured 1 MiB; run bun scripts\/ci-check-budgets.ts refresh$/mu,
    );
    expect(output).not.toContain("Peak memory of Heavy check");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("priority schedules heavier checks first while preserving tie order and registry reporting", async () => {
  const weights: Record<string, number> = {
    FastFirst: 5,
    MediumA: 40,
    MediumB: 40,
    SlowLast: 180,
  };
  const planned: PlannedCheck[] = Object.keys(weights).map((name) => ({
    check: check(name),
    status: "selected",
    env: {},
    continueOnError: false,
  }));
  const started: string[] = [];
  const reported: string[] = [];
  const results = await runChecks({
    planned,
    concurrency: 1,
    priority: (pooled) => weights[pooled.name] ?? 0,
    launch: async (_index, pooled): Promise<Launched> => {
      started.push(pooled.name);
      return { exitCode: 0, stopped: undefined, maxRssBytes: undefined };
    },
    report: (_index, result) => {
      reported.push(result.name);
    },
  });
  expect(started).toEqual(["SlowLast", "MediumA", "MediumB", "FastFirst"]);
  expect(reported).toEqual(["FastFirst", "MediumA", "MediumB", "SlowLast"]);
  expect(results.map(({ name }) => name)).toEqual(reported);
});
