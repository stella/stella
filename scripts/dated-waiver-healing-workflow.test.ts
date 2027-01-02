import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { GIT_LIST_FILES } from "../packages/scripts/src/git-tracked-paths.ts";
import {
  DOC_PHASE_BUDGET_MS,
  DOC_PROBE_TIMEOUT_MS,
  PROBE_PHASE_BUDGET_MS,
} from "./dated-waiver-probes";
import { evaluate } from "./github-expression";
import { workflowCiInstallFlags } from "./workflow-steps";

const workflow = v.parse(
  v.object({
    on: v.object({
      schedule: v.array(v.object({ cron: v.string() })),
      workflow_dispatch: v.unknown(),
    }),
    concurrency: v.object({ "cancel-in-progress": v.boolean() }),
    permissions: v.record(v.string(), v.string()),
    jobs: v.object({
      heal: v.object({
        if: v.string(),
        "timeout-minutes": v.number(),
        permissions: v.record(v.string(), v.string()),
        steps: v.array(
          v.looseObject({
            name: v.string(),
            id: v.optional(v.string()),
            if: v.optional(v.string()),
            uses: v.optional(v.string()),
            run: v.optional(v.string()),
            "timeout-minutes": v.optional(v.number()),
            with: v.optional(v.record(v.string(), v.unknown())),
            env: v.optional(v.record(v.string(), v.string())),
          }),
        ),
      }),
    }),
  }),
  Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/dated-waiver-healing.yml", import.meta.url),
      "utf-8",
    ),
  ),
);

const steps = workflow.jobs.heal.steps;
const requiredStep = (name: string) => {
  const step = steps.find((candidate) => candidate.name === name);
  if (!step) {
    throw new TypeError(`Missing healing step: ${name}`);
  }
  return step;
};

test("scheduled healing is serialized and cannot write through the workflow token", () => {
  expect(workflow.on.schedule).toHaveLength(1);
  expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
  expect(workflow.permissions).toEqual({});
  expect(workflow.jobs.heal.permissions).toEqual({
    contents: "read",
    "pull-requests": "read",
    checks: "read",
  });
  expect(workflow.jobs.heal.if).toBe("github.repository == 'stella/stella'");
  expect(requiredStep("Checkout default branch").with).toMatchObject({
    ref: `\${{ github.event.repository.default_branch }}`,
    "persist-credentials": false,
  });
});

test("package and probe execution precede conditional write credential minting", () => {
  const token = requiredStep("Mint app token");
  const probe = requiredStep("Probe dated entries");
  const publish = requiredStep("Publish healing results");
  const condition =
    "steps.probe.outputs.write_needed == 'true' && inputs.dry_run != true";
  expect(steps.indexOf(requiredStep("Install dependencies"))).toBeLessThan(
    steps.indexOf(probe),
  );
  expect(steps.indexOf(probe)).toBeLessThan(steps.indexOf(token));
  expect(probe.env?.["GH_TOKEN"]).toBe(`\${{ github.token }}`);
  expect(token.if).toBe(condition);
  expect(publish.if).toBe(condition);
  expect(requiredStep("Validate private task configuration").if).toBe(
    condition,
  );
  for (const step of steps.slice(0, steps.indexOf(token))) {
    expect(JSON.stringify(step)).not.toContain("app-token.outputs.token");
  }
  expect(
    Object.fromEntries(
      Object.entries(token.with ?? {}).filter(([key]) =>
        key.startsWith("permission-"),
      ),
    ),
  ).toEqual({
    "permission-contents": "write",
    "permission-issues": "write",
    "permission-pull-requests": "write",
  });
  expect(token.with?.["repositories"]).toContain("DATED_WAIVER_FIX_REPOSITORY");
  expect(publish.env?.["GH_READ_TOKEN"]).toBe(`\${{ github.token }}`);
});

test("probe evidence stays local and public output does not expose failed probes", () => {
  const probe = requiredStep("Probe dated entries");
  const publish = requiredStep("Publish healing results");
  const evidenceArgument =
    '--evidence "$RUNNER_TEMP/dated-waiver-evidence.json"';
  expect(probe.run).toContain(`--probe ${evidenceArgument}`);
  expect(publish.run).toContain(`--publish ${evidenceArgument}`);
  expect(requiredStep("Remove local evidence")).toMatchObject({
    if: "always()",
    run: 'rm -f "$RUNNER_TEMP/dated-waiver-evidence.json"',
  });
  for (const step of steps) {
    expect(step.uses ?? "").not.toContain("upload-artifact");
    expect(step.run ?? "").not.toMatch(/\b(cat|tee)\b|gh pr merge/u);
  }
});

test("the shared probe deadline preserves a separate publication budget", () => {
  const minuteMs = 60_000;
  const probeMinutes = v.parse(
    v.number(),
    requiredStep("Probe dated entries")["timeout-minutes"],
  );
  const publishMinutes = v.parse(
    v.number(),
    requiredStep("Publish healing results")["timeout-minutes"],
  );
  expect(PROBE_PHASE_BUDGET_MS).toBeGreaterThan(0);
  // The last documentation probe may start just before its phase ends.
  expect(
    PROBE_PHASE_BUDGET_MS + DOC_PHASE_BUDGET_MS + DOC_PROBE_TIMEOUT_MS,
  ).toBeLessThan(probeMinutes * minuteMs);
  expect(probeMinutes).toBeLessThan(workflow.jobs.heal["timeout-minutes"]);
  expect(publishMinutes).toBeGreaterThanOrEqual(15);
  const allocatedMinutes = steps.reduce(
    (total, step) => total + (step["timeout-minutes"] ?? 0),
    0,
  );
  // Checkout and Bun setup have at least two minutes outside these allocations.
  expect(allocatedMinutes).toBeLessThanOrEqual(
    workflow.jobs.heal["timeout-minutes"] - 2,
  );
  for (const name of [
    "Install dependencies",
    "Probe dated entries",
    "Validate private task configuration",
    "Mint app token",
    "Publish healing results",
  ]) {
    expect(requiredStep(name)["timeout-minutes"]).toBeGreaterThan(0);
  }
  expect(requiredStep("Publish healing results").if).toBe(
    "steps.probe.outputs.write_needed == 'true' && inputs.dry_run != true",
  );
});

test("a dispatched dry run probes and checks but never mints a write token", () => {
  const writeSteps = [
    "Validate private task configuration",
    "Mint app token",
    "Publish healing results",
  ].map(requiredStep);
  const runs = (inputs: Record<string, boolean>) =>
    writeSteps.map(({ if: condition }) =>
      evaluate(condition ?? "true", {
        values: {
          "steps.probe.outputs.write_needed": "true",
          ...Object.fromEntries(
            Object.entries(inputs).map(([key, value]) => [
              `inputs.${key}`,
              value,
            ]),
          ),
        },
        fallback: (name) => (name.startsWith("inputs.") ? null : undefined),
      }),
    );
  // A schedule has no inputs; a plain dispatch publishes like the schedule.
  expect(runs({})).toEqual([true, true, true]);
  expect(runs({ dry_run: false })).toEqual([true, true, true]);
  expect(runs({ dry_run: true })).toEqual([false, false, false]);
  expect(requiredStep("Probe dated entries").if).toBeUndefined();
  expect(
    requiredStep("Check every dated waiver on the default branch").if,
  ).toBe(`\${{ !cancelled() }}`);
  expect(workflow.on.workflow_dispatch).toMatchObject({
    inputs: { dry_run: { type: "boolean", default: false } },
  });
});

test("every healing job has an explicit main event policy", () => {
  const policy = v.parse(
    v.object({ jobs: v.record(v.string(), v.string()) }),
    JSON.parse(
      readFileSync(
        new URL("../.github/ci-event-policy.json", import.meta.url),
        "utf-8",
      ),
    ),
  );
  for (const job of Object.keys(workflow.jobs)) {
    expect(policy.jobs[`dated-waiver-healing.yml/${job}`]).toBe("main");
  }
});

// A deferred version head has no ci-result and cannot merge. No other plan
// dependency is allowed: a failed plan must still run the expiry gate.
const versionException =
  " && (github.head_ref != 'changeset-release/main' || needs.ci-plan.outputs.version_deferred != 'true')";
const validExpiryGate = (condition: string) => {
  const parts = condition.split(versionException);
  return parts.length === 2 && !parts.join("").includes("needs.");
};

test("the PR expiry gate admits exactly one literal version exception", () => {
  const condition = `!cancelled()${versionException}`;
  expect(validExpiryGate(condition)).toBe(true);
  for (const invalid of [
    "!cancelled()",
    condition + versionException,
    `${condition} && needs.ci-plan.result == 'success'`,
    condition.replace("changeset-release/main", "feature"),
    condition.replace("!= 'true'", "== 'false'"),
    condition.replace("'true'", "'other'"),
    condition.replace(" || ", " && "),
  ]) {
    expect(validExpiryGate(invalid), invalid).toBe(false);
  }
});

test("required CI expiry checks cannot be skipped by paths, reuse, or queue depth", () => {
  const ci = v.parse(
    v.object({
      jobs: v.object({
        "ci-quick-checks": v.object({
          if: v.string(),
          needs: v.string(),
          steps: v.array(
            v.looseObject({
              name: v.string(),
              if: v.optional(v.string()),
              run: v.optional(v.string()),
              "continue-on-error": v.optional(v.boolean()),
              with: v.optional(v.record(v.string(), v.unknown())),
              env: v.optional(v.record(v.string(), v.string())),
            }),
          ),
        }),
        "pr-heavy-gate": v.object({
          if: v.string(),
          needs: v.string(),
          steps: v.array(
            v.looseObject({
              name: v.string(),
              if: v.optional(v.string()),
              run: v.optional(v.string()),
              "continue-on-error": v.optional(v.boolean()),
              with: v.optional(v.record(v.string(), v.unknown())),
              env: v.optional(v.record(v.string(), v.string())),
            }),
          ),
        }),
        "ci-result": v.object({
          needs: v.array(v.string()),
          steps: v.array(
            v.looseObject({
              name: v.string(),
              env: v.optional(v.record(v.string(), v.string())),
            }),
          ),
        }),
      }),
    }),
    Bun.YAML.parse(
      readFileSync(
        new URL("../.github/workflows/ci.yml", import.meta.url),
        "utf-8",
      ),
    ),
  );
  const expiry = ci.jobs["ci-quick-checks"];
  const pullRequestExpiry = ci.jobs["pr-heavy-gate"];
  expect(expiry.needs).toBe("ci-plan");
  expect(pullRequestExpiry.needs).toBe("ci-plan");
  expect(expiry.if).not.toContain("needs.");
  expect(validExpiryGate(pullRequestExpiry.if), pullRequestExpiry.if).toBe(
    true,
  );
  const result = ci.jobs["ci-result"];
  expect(result.needs).toContain("ci-quick-checks");
  const outcome = result.steps.find(
    ({ name }) => name === "Evaluate CI outcome",
  );
  if (!outcome) {
    throw new TypeError("Missing required CI outcome step");
  }
  expect(JSON.parse(outcome.env?.["JOB_SCOPES"] ?? "{}")).toMatchObject({
    "ci-quick-checks": null,
    "pr-heavy-gate": null,
  });
  expect(JSON.parse(outcome.env?.["FAST_REQUIRED"] ?? "[]")).toContain(
    "pr-heavy-gate",
  );
  const guardSteps = expiry.steps.filter(({ name }) =>
    name.startsWith("dated-waiver-expiry: "),
  );
  expect(guardSteps).toHaveLength(3);
  for (const event of ["pull_request", "merge_group", "workflow_dispatch"]) {
    const context = {
      values: {
        "github.event_name": event,
        "github.head_ref": "feature",
        "needs.ci-plan.outputs.version_deferred": "",
        "github.event.action": "reopened",
        "github.event.pull_request.draft": false,
        "needs.ci-plan.outputs.run_required": "false",
        "needs.ci-plan.outputs.package_checks_required": "false",
        "needs.ci-plan.outputs.docs_checks_required": "true",
        "needs.ci-plan.outputs.pr_depth_reused": "true",
        "inputs.heavy_only": false,
        "inputs.pr_depth_only": true,
      },
      status: { always: true, cancelled: false },
    };
    const carrier = event === "pull_request" ? pullRequestExpiry : expiry;
    context.values["inputs.pr_depth_only"] = event !== "pull_request";
    expect(evaluate(carrier.if, context), event).toBe(true);
    if (event === "pull_request") {
      const version = {
        ...context.values,
        "github.head_ref": "changeset-release/main",
      };
      expect(
        evaluate(carrier.if, {
          values: {
            ...version,
            "needs.ci-plan.result": "failure",
            "needs.ci-plan.outputs.version_deferred": "",
          },
          status: { ...context.status, failure: true, success: false },
        }),
      ).toBe(true);
      expect(
        evaluate(carrier.if, {
          ...context,
          values: {
            ...version,
            "needs.ci-plan.result": "success",
            "needs.ci-plan.outputs.version_deferred": "true",
          },
        }),
      ).toBe(false);
    }
    for (const step of guardSteps) {
      expect(evaluate(step.if ?? "true", context), step.name).toBe(true);
    }
    // A heavy-only dispatch adds heavy suites to a tree whose merge group
    // already ran this thin job, so it is the one run that skips it.
    expect(
      evaluate(carrier.if, {
        ...context,
        values: { ...context.values, "inputs.heavy_only": true },
      }),
      event,
    ).toBe(false);
    // An enqueued head skips it: its merge group runs it on the queued tree.
    expect(
      evaluate(carrier.if, {
        ...context,
        values: { ...context.values, "github.event.action": "enqueued" },
      }),
      event,
    ).toBe(event !== "pull_request");
  }
  const install = expiry.steps.find(
    ({ name }) => name === "Install dependencies",
  );
  const check = expiry.steps.find(
    ({ name }) =>
      name ===
      "dated-waiver-expiry: Check dated waiver expiry on the current tree",
  );
  const trackedFiles = expiry.steps.find(
    ({ name }) =>
      name === "dated-waiver-expiry: List tracked files for dated waiver guard",
  );
  if (!install) {
    throw new TypeError("Missing dated waiver install");
  }
  expect(workflowCiInstallFlags(install)).toEqual([
    "--frozen-lockfile",
    "--ignore-scripts",
  ]);
  expect(trackedFiles?.run).toBe(
    `git ${GIT_LIST_FILES} -z > "$RUNNER_TEMP/dated-waiver-tracked-files"`,
  );
  // Offline, over the tracked tree, always scoped to the run's change: an
  // unset list fails the check instead of widening it to every waiver.
  expect(check?.run).toBe(
    'bun --preload ./scripts/offline-network-preload.ts scripts/dated-waivers.ts --check --tracked-files "$RUNNER_TEMP/dated-waiver-tracked-files" --changed-files "$DATED_WAIVER_CHANGED_FILES" --base-files "$RUNNER_TEMP/dated-waiver-base-files"',
  );
  for (const step of guardSteps) {
    expect(step.env?.["GH_TOKEN"]).toBeUndefined();
    expect(step["continue-on-error"]).not.toBe(true);
  }
});

// A run lists the change it carries, so a waiver that elapses overnight fails
// the change touching its file, never a main run that changed nothing.
test("CI expiry runs list the files their change touched", () => {
  const ci: unknown = Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/ci.yml", import.meta.url),
      "utf-8",
    ),
  );
  const quickChecks = v.parse(
    v.object({
      jobs: v.object({
        "ci-quick-checks": v.object({
          steps: v.array(
            v.looseObject({ name: v.string(), run: v.optional(v.string()) }),
          ),
        }),
      }),
    }),
    ci,
  ).jobs["ci-quick-checks"].steps;
  const list = quickChecks.find(
    ({ name }) => name === "dated-waiver-expiry: List files the change touches",
  )?.run;
  expect(list?.trim()).toBe("bash scripts/dated-waiver-changed-files.sh");
  const listing = readFileSync(
    new URL("dated-waiver-changed-files.sh", import.meta.url),
    "utf-8",
  );
  const directory = mkdtempSync(path.join(tmpdir(), "dated-waiver-scope-"));
  const runnerTemp = mkdtempSync(path.join(tmpdir(), "dated-waiver-runner-"));
  try {
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: directory });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim();
    };
    const commit = (file: string) => {
      writeFileSync(path.join(directory, file), `${file}\n`);
      git("add", file);
      git("commit", "--quiet", "--message", file);
    };
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.email", "ci@example.invalid");
    git("config", "user.name", "CI");
    commit("readme.md");
    const before = git("rev-parse", "HEAD");
    // One push carries the waiver change and then an unrelated commit.
    commit("waivers.ts");
    commit("unrelated.ts");
    git("update-ref", "refs/remotes/origin/main", before);

    const listed = (event: string, env: Record<string, string> = {}) => {
      const githubEnv = path.join(runnerTemp, `${event}.env`);
      writeFileSync(githubEnv, "");
      const run = Bun.spawnSync(
        [
          "bash",
          "-euo",
          "pipefail",
          "-c",
          listing.replace(
            /^.*bun scripts\/dated-waiver-base\.ts.*$/mu,
            'printf "%s" "$base" > "$RUNNER_TEMP/base-ref"',
          ),
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            GITHUB_ENV: githubEnv,
            GITHUB_EVENT_NAME: event,
            RUNNER_TEMP: runnerTemp,
            TARGET_REF: "",
            PUSH_BEFORE: "",
            ...env,
          },
        },
      );
      expect(run.stderr.toString(), event).toBe("");
      expect(run.exitCode, event).toBe(0);
      const changed = path.join(runnerTemp, "dated-waiver-changed-files");
      expect(readFileSync(githubEnv, "utf-8"), event).toBe(
        `DATED_WAIVER_CHANGED_FILES=${changed}\n`,
      );
      const expectedBase =
        event === "pull_request" ||
        event === "merge_group" ||
        (event === "push" && env["PUSH_BEFORE"] === before)
          ? before
          : "";
      expect(readFileSync(path.join(runnerTemp, "base-ref"), "utf-8")).toBe(
        expectedBase,
      );
      return readFileSync(changed, "utf-8");
    };

    expect(listed("push", { PUSH_BEFORE: before })).toBe(
      "unrelated.ts\0waivers.ts\0",
    );
    // A pushed-from commit outside the checkout lists nothing: the merge group
    // already checked the change, and an expiry alone never fails main.
    expect(listed("push", { PUSH_BEFORE: "0".repeat(40) })).toBe("");
    expect(listed("pull_request", { TARGET_REF: "main" })).toBe(
      "unrelated.ts\0waivers.ts\0",
    );
    expect(listed("merge_group", { TARGET_REF: "refs/heads/main" })).toBe(
      "unrelated.ts\0waivers.ts\0",
    );
    for (const event of ["schedule", "workflow_dispatch"]) {
      expect(listed(event), event).toBe("");
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
    rmSync(runnerTemp, { force: true, recursive: true });
  }
});
