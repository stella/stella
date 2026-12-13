import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { createSha256 } from "@stll/sha256/node";

import { CANONICAL_CANCEL_STEP } from "./ci-cancellation-contract";
import configuredBudgets from "./code-quality-task-budgets.json" with { type: "json" };
import {
  measuredShardBudget,
  shardBudgetViolation,
} from "./e2e-shard-deadline";
import { allE2eMatrix, E2E_SHARD_COUNT } from "./e2e-spec-shards-core";
import { evaluate } from "./github-expression";
import { lexShell } from "./install-free-ci";

const jobSchema = v.object({
  "timeout-minutes": v.number(),
  steps: v.array(
    v.object({
      id: v.optional(v.string()),
      name: v.string(),
      if: v.optional(v.string()),
      run: v.optional(v.string()),
      uses: v.optional(v.string()),
      with: v.optional(
        v.object({ "installer-budget-ms": v.optional(v.string()) }),
      ),
      "timeout-minutes": v.optional(v.union([v.number(), v.string()])),
    }),
  ),
});
const workflow = v.parse(
  v.object({ jobs: v.object({ "e2e-production-shard": v.unknown() }) }),
  Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/ci.yml", import.meta.url),
      "utf-8",
    ),
  ),
);
const parsedJob = v.parse(jobSchema, workflow.jobs["e2e-production-shard"]);
const job = {
  "timeout-minutes": parsedJob["timeout-minutes"],
  strategy: { matrix: allE2eMatrix() },
  steps: parsedJob.steps,
};

const deadlineMinutes = (deadline: number | string, shard: number | string) =>
  typeof deadline === "number"
    ? deadline
    : v.parse(
        v.number(),
        evaluate(deadline, {
          values: {
            "steps.e2e-budget.outputs.minutes": String(
              typeof shard === "number"
                ? measuredShardBudget(shard).minutes
                : 1,
            ),
          },
        }),
      );

type ReservedStep = {
  step: (typeof job.steps)[number];
  minutes: number;
  /** Context paths the step's condition reads. */
  reads: ReadonlySet<string>;
};

const conditionReads = (condition: string | undefined): Set<string> => {
  const reads = new Set<string>();
  if (condition !== undefined) {
    evaluate(condition, {
      values: {},
      fallback: (reference) => {
        reads.add(reference);
        return undefined;
      },
    });
  }
  return reads;
};

type WorstCaseMinutesOptions = {
  reserved: readonly ReservedStep[];
  shard: number | string;
  /** Outcomes of earlier steps, by context path. */
  outcomes?: Record<string, "success" | "failure" | "skipped">;
};

/**
 * Upper bound over every combination of step outcomes. A step whose condition
 * holds may succeed, fail, or be skipped after an earlier failure, which costs
 * none of its minutes; a step whose condition is false is skipped. Only
 * outcomes a later condition reads can change the total.
 */
const worstCaseMinutes = ({
  reserved,
  shard,
  outcomes = {},
}: WorstCaseMinutesOptions): number => {
  const [current, ...later] = reserved;
  if (current === undefined) {
    return 0;
  }
  const { step, minutes } = current;
  const active =
    step.if === undefined
      ? true
      : evaluate(step.if, {
          values: {
            "github.event_name": "merge_group",
            "github.event.pull_request.head.repo.fork": false,
            "github.token": "test-token",
            "matrix.shard": shard,
            // Merge groups plan every production leg.
            "needs.ci-plan.outputs.e2e_production_mode": "full",
            ...outcomes,
          },
          // Include failure-only uploads as well as tests for a conservative cap.
          status: {
            always: true,
            cancelled: false,
            failure: true,
            success: true,
          },
        });
  expect(typeof active, step.name).toBe("boolean");
  const spent = active === true ? minutes : 0;
  const outcomePath = `steps.${step.id ?? ""}.outcome`;
  if (!later.some(({ reads }) => reads.has(outcomePath))) {
    return spent + worstCaseMinutes({ reserved: later, shard, outcomes });
  }
  const after = (outcome: "success" | "failure" | "skipped") =>
    worstCaseMinutes({
      reserved: later,
      shard,
      outcomes: { ...outcomes, [outcomePath]: outcome },
    });
  return active === true
    ? Math.max(
        spent + after("success"),
        spent + after("failure"),
        after("skipped"),
      )
    : after("skipped");
};

const budgetViolations = (candidate: typeof job) => {
  const restoreHeadroomMs = 30_000;
  const violations: string[] = [];
  const isInstall = (step: (typeof candidate.steps)[number]) =>
    step.uses === "$/.github/actions/ci-install" ||
    step.uses === "./.github/actions/ci-install";
  if (candidate.steps.filter(isInstall).length !== 1) {
    violations.push("production shards need exactly one scoped install owner");
  }
  for (const shard of candidate.strategy.matrix.shard) {
    const reserved: ReservedStep[] = [];
    for (const step of candidate.steps) {
      // Cancellation and runner post hooks share the two-minute job margin.
      if (step.name === CANONICAL_CANCEL_STEP.name) {
        continue;
      }
      const deadline = step["timeout-minutes"];
      let allocation = 0;
      if (isInstall(step)) {
        if (deadline !== undefined) {
          violations.push(`${step.name} must use only the job deadline`);
        }
        const budget = Number(step.with?.["installer-budget-ms"]);
        if (!Number.isSafeInteger(budget) || budget <= 0) {
          violations.push(`${step.name} needs a positive warning allowance`);
        } else {
          // Reserve the warning allowance inside the outer job budget; a
          // progressing install may use remaining job time beyond this allowance.
          allocation = Math.ceil((budget + restoreHeadroomMs) / 60_000);
        }
      } else if (
        deadline === undefined ||
        deadlineMinutes(deadline, shard) <= 0
      ) {
        violations.push(`${step.name} needs an independent deadline`);
      } else {
        allocation = deadlineMinutes(deadline, shard);
      }
      reserved.push({
        step,
        minutes: allocation,
        reads: conditionReads(step.if),
      });
    }
    const total = worstCaseMinutes({ reserved, shard });
    if (candidate["timeout-minutes"] < total + 2) {
      violations.push(`shard ${shard} loses phase budget or cleanup margin`);
    }
  }
  return violations;
};

test("every production shard reserves install warning time, phase deadlines and cleanup inside its job", () => {
  expect(budgetViolations(job)).toEqual([]);
});

test("the shard budget guard rejects install deadlines, missing install allowances and unbounded phases", () => {
  expect(
    budgetViolations({ ...job, "timeout-minutes": 12 }).length,
  ).toBeGreaterThan(0);
  for (const step of job.steps) {
    if (step.name === CANONICAL_CANCEL_STEP.name) {
      continue;
    }
    if (
      step.uses === "$/.github/actions/ci-install" ||
      step.uses === "./.github/actions/ci-install"
    ) {
      expect(
        budgetViolations({
          ...job,
          steps: job.steps.map((entry) =>
            entry === step ? { ...entry, "timeout-minutes": 2 } : entry,
          ),
        }),
      ).toContain(`${step.name} must use only the job deadline`);
      expect(
        budgetViolations({
          ...job,
          steps: job.steps.map((entry) =>
            entry === step ? { ...entry, with: undefined } : entry,
          ),
        }),
      ).toContain(`${step.name} needs a positive warning allowance`);
      expect(
        budgetViolations({
          ...job,
          steps: job.steps.filter((entry) => entry !== step),
        }),
      ).toContain("production shards need exactly one scoped install owner");
      continue;
    }
    const unbounded = {
      ...job,
      steps: job.steps.map((entry) =>
        entry === step
          ? { id: entry.id, name: entry.name, if: entry.if }
          : entry,
      ),
    };
    expect(budgetViolations(unbounded)).toContain(
      `${step.name} needs an independent deadline`,
    );
  }
});

const overrun = (shard: number | string) =>
  `shard ${shard} loses phase budget or cleanup margin`;

test("a follow-up to any outcome of the baseline preparation counts towards its shard", () => {
  const followUp = {
    name: "Follow-up",
    // With the cleanup margin this alone fills the job.
    "timeout-minutes": job["timeout-minutes"] - 2,
  };
  expect(budgetViolations({ ...job, steps: [followUp] })).not.toContain(
    overrun("network-baseline"),
  );
  const id =
    job.steps.find(
      ({ uses }) => uses === "./.github/actions/prepare-network-baseline",
    )?.id ?? expect.unreachable("baseline preparation step needs an id");
  const withFollowUp = (condition: string) =>
    budgetViolations({
      ...job,
      steps: [...job.steps, { ...followUp, if: condition }],
    });
  for (const outcome of ["success", "failure"]) {
    expect(
      withFollowUp(`always() && steps.${id}.outcome == '${outcome}'`),
      outcome,
    ).toEqual([overrun("network-baseline")]);
  }
  // Other shards never run the preparation; its own shard can skip it after an
  // earlier failure.
  expect(withFollowUp(`always() && steps.${id}.outcome == 'skipped'`)).toEqual(
    job.strategy.matrix.shard.map(overrun),
  );
  // An outcome no earlier step can produce is an error, not an inactive step.
  expect(() => withFollowUp("steps.missing.outcome == 'success'")).toThrow(
    "Follow-up",
  );
});

test("the shard budget adds the minutes of the longest outcome path", () => {
  const install = {
    name: "Install dependencies",
    uses: "./.github/actions/ci-install",
    // One minute and the restore headroom round up to two minutes.
    with: { "installer-budget-ms": "60000" },
  };
  const prepare = { id: "prepare", name: "Prepare", "timeout-minutes": 5 };
  const after = (outcome: string, minutes: number) => ({
    name: `After ${outcome}`,
    if: `always() && steps.prepare.outcome == '${outcome}'`,
    "timeout-minutes": minutes,
  });
  for (const { steps, minutes } of [
    { steps: [], minutes: 2 + 5 },
    { steps: [after("success", 10)], minutes: 2 + 5 + 10 },
    // Only one outcome happens, so the longer path decides, not their sum.
    {
      steps: [after("success", 4), after("failure", 9)],
      minutes: 2 + 5 + 9,
    },
    {
      steps: [after("success", 9), after("failure", 4)],
      minutes: 2 + 5 + 9,
    },
    // A skipped preparation spends none of its own minutes.
    { steps: [after("skipped", 12)], minutes: 2 + 12 },
    { steps: [after("skipped", 3)], minutes: 2 + 5 },
  ]) {
    const violations = (timeout: number) =>
      budgetViolations({
        "timeout-minutes": timeout,
        strategy: { matrix: { shard: ["only"] } },
        steps: [install, prepare, ...steps],
      });
    const label = steps.map(({ name }) => name).join(", ");
    expect(violations(minutes + 2), label).toEqual([]);
    expect(violations(minutes + 1), label).toEqual([overrun("only")]);
  }
});

const STARTUP_MARGIN_MS = 30_000;

test("every shard Playwright deadline exceeds its configured test timeout and startup margin", async () => {
  let checked = 0;
  for (const step of job.steps) {
    if (!step.run?.includes("setup-playwright/run-in-image.sh")) {
      continue;
    }
    for (const event of lexShell(step.run)) {
      if (event.type !== "command" || !event.words.includes("bun")) {
        continue;
      }
      const filterIndex = event.words.indexOf("--filter");
      if (filterIndex === -1) {
        continue;
      }
      const workspace = v.parse(v.string(), event.words.at(filterIndex + 1));
      const script = v.parse(v.string(), event.words.at(filterIndex + 2));
      const directory = path.resolve(
        import.meta.dir,
        "../apps",
        workspace.replace(/^@stll\//u, ""),
      );
      const manifest = v.parse(
        v.object({ scripts: v.record(v.string(), v.string()) }),
        JSON.parse(readFileSync(path.join(directory, "package.json"), "utf-8")),
      );
      const command = v.parse(v.string(), manifest.scripts[script]);
      const words = [...lexShell(command)].flatMap((entry) =>
        entry.type === "command" ? entry.words : [],
      );
      expect(words, step.name).toContain("playwright");
      const config = v.parse(
        v.string(),
        words.at(words.indexOf("--config") + 1),
      );
      const loaded: unknown = (await import(path.join(directory, config)))
        .default;
      const options = v.parse(
        v.object({
          timeout: v.number(),
          projects: v.optional(
            v.array(v.object({ timeout: v.optional(v.number()) })),
            [],
          ),
        }),
        loaded,
      );
      const testTimeout = Math.max(
        options.timeout,
        ...options.projects.map(
          (project) => project.timeout ?? options.timeout,
        ),
      );
      const deadline =
        deadlineMinutes(
          v.parse(v.union([v.number(), v.string()]), step["timeout-minutes"]),
          1,
        ) * 60_000;
      expect(deadline, step.name).toBeGreaterThan(
        testTimeout + STARTUP_MARGIN_MS,
      );
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test("every shard inherits a measured parent budget with the sparse-sample margin", () => {
  expect(
    [
      ...new Set(
        configuredBudgets.e2eProductionShards.samples.map(({ shard }) => shard),
      ),
    ].toSorted((left, right) => left - right),
  ).toEqual([1, 2]);
  const step = job.steps.find(({ name }) => name === "Run Playwright shard");
  expect(step?.["timeout-minutes"]).toBe(
    `\${{ fromJSON(steps.e2e-budget.outputs.minutes) }}`,
  );
  for (let shard = 1; shard <= E2E_SHARD_COUNT; shard++) {
    const budget = measuredShardBudget(shard);
    const samples = configuredBudgets.e2eProductionShards.samples.filter(
      (sample) => sample.shard === Math.ceil(shard / 2),
    );
    expect(budget.seconds).toBeGreaterThanOrEqual(budget.p95 * 1.5);
    for (const sample of samples) {
      expect(budget.seconds).toBeGreaterThanOrEqual(sample.seconds * 2);
    }
    expect(budget.minutes * 60).toBeGreaterThanOrEqual(budget.seconds + 30);
    expect(shardBudgetViolation(shard, budget.seconds)).toBeUndefined();
    expect(shardBudgetViolation(shard, budget.seconds + 1)).toContain(
      "exceeding its measured",
    );
  }
});

test("changing the measured shard split requires fresh wall-time evidence", () => {
  const run = v.parse(
    v.string(),
    job.steps.find(({ name }) => name === "Run Playwright shard")?.run,
  );
  const fingerprint = (command: string) => {
    const hash = createSha256().update(command);
    for (const file of configuredBudgets.e2eProductionShards.planFiles) {
      hash.update(readFileSync(new URL(`../${file}`, import.meta.url)));
    }
    return hash.digest("hex");
  };
  expect(
    fingerprint(run),
    "Remeasure the current split before updating its fingerprint",
  ).toBe(configuredBudgets.e2eProductionShards.planSha256);
  // The shard total comes from the matrix planner's step output: changing it
  // must change the fingerprint.
  const shardTotal = `/\${{ steps.e2e-shards.outputs.count }}`;
  expect(run).toContain(shardTotal);
  expect(fingerprint(run.replaceAll(shardTotal, "/5"))).not.toBe(
    configuredBudgets.e2eProductionShards.planSha256,
  );
  expect(run).toContain(
    `bun --preload ./scripts/offline-network-preload.ts scripts/e2e-shard-deadline.ts --check \${{ matrix.shard }} "$SECONDS"`,
  );
  expect(run).toContain("SECONDS=0");
});

test("the workflow publishes computed deadlines and an over-budget shard fails with an annotation", () => {
  const budgetStep = v.parse(
    v.string(),
    job.steps.find(({ name }) => name === "Resolve e2e shard budget")?.run,
  );
  const outputDirectory = mkdtempSync(
    path.join(tmpdir(), "e2e-budget-output-"),
  );
  const output = path.join(outputDirectory, "github-output");
  try {
    for (const shard of allE2eMatrix().shard) {
      writeFileSync(output, "");
      const result = Bun.spawnSync(
        [
          "bash",
          "-euc",
          budgetStep.replaceAll(`\${{ matrix.shard }}`, () => String(shard)),
        ],
        {
          cwd: path.resolve(import.meta.dir, ".."),
          env: { ...process.env, GITHUB_OUTPUT: output },
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(readFileSync(output, "utf-8").trim()).toBe(
        `minutes=${typeof shard === "number" ? measuredShardBudget(shard).minutes : 1}`,
      );
    }
  } finally {
    rmSync(outputDirectory, { recursive: true, force: true });
  }
  const result = Bun.spawnSync([
    process.execPath,
    "--preload",
    path.join(import.meta.dir, "offline-network-preload.ts"),
    path.join(import.meta.dir, "e2e-shard-deadline.ts"),
    "--check",
    "2",
    String(measuredShardBudget(2).seconds + 1),
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("::error::Shard 2");
  expect(result.stderr.toString()).toContain("exceeding its measured");
});
