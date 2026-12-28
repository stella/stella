import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { type Context, evaluate, type Value } from "./github-expression";
import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const source: unknown = Bun.YAML.parse(
  readFileSync(
    new URL("../.github/workflows/api-test-memory.yml", import.meta.url),
    "utf-8",
  ),
);

const workflow = v.parse(
  v.object({
    on: v.object({
      schedule: v.array(v.object({ cron: v.string() })),
      workflow_dispatch: v.object({
        inputs: v.object({ scope: v.object({ options: v.array(v.string()) }) }),
      }),
    }),
    jobs: v.object({
      measure: v.object({ if: v.string() }),
      "measure-outdated": v.object({ if: v.string() }),
      "random-order": v.object({ if: v.string() }),
      refresh: v.object({ if: v.string(), needs: v.array(v.string()) }),
    }),
  }),
  source,
);

type Outcome = {
  /** What measure-outdated reported; null when it reported nothing. */
  count: string | null;
  result?: "success" | "failure";
  ref?: string;
  cancelled?: boolean;
};

const contextOf = (
  values: Record<string, Value>,
  { ref = "refs/heads/main", cancelled = false }: Partial<Outcome>,
): Context => ({
  values: {
    "github.repository": "stella/stella",
    "github.ref": ref,
    ...values,
  },
  // Everything a trigger, a skipped job or a skipped step leaves out.
  fallback: () => null,
  status: { always: true, cancelled },
});

/** Whether each job runs for this trigger, when its measure job ends so. */
const jobsFor = (trigger: Record<string, Value>, outcome: Outcome) => {
  const { count, result = "success" } = outcome;
  const {
    measure,
    "measure-outdated": outdated,
    "random-order": randomOrder,
    refresh,
  } = workflow.jobs;
  const sweep = evaluate(measure.if, contextOf(trigger, outcome));
  const nightly = evaluate(outdated.if, contextOf(trigger, outcome));
  const needs = {
    "needs.measure.result": sweep === true ? result : "skipped",
    "needs.measure-outdated.result": nightly === true ? result : "skipped",
    "needs.measure-outdated.outputs.count": nightly === true ? count : null,
  };
  return {
    measure: sweep,
    "measure-outdated": nightly,
    "random-order": evaluate(randomOrder.if, contextOf(trigger, outcome)),
    refresh: evaluate(refresh.if, contextOf({ ...trigger, ...needs }, outcome)),
  };
};

const triggers = [
  ...workflow.on.schedule.map(({ cron }) => ({
    "github.event_name": "schedule",
    "github.event.schedule": cron,
  })),
  ...workflow.on.workflow_dispatch.inputs.scope.options.map((scope) => ({
    "github.event_name": "workflow_dispatch",
    "inputs.scope": scope,
  })),
];
const refreshes = (outcome: Outcome) =>
  triggers.map((trigger) => jobsFor(trigger, outcome).refresh);

test("every trigger has its jobs, and the table is refreshed from what was measured", () => {
  const started = (trigger: Record<string, Value>) =>
    Object.entries(jobsFor(trigger, { count: "3" }))
      .filter(([, runs]) => runs === true)
      .map(([job]) => job);
  expect(triggers.map(started)).toEqual([
    ["measure", "random-order", "refresh"],
    ["measure-outdated", "random-order", "refresh"],
    ["measure", "refresh"],
    ["measure-outdated", "refresh"],
    ["random-order"],
  ]);
  expect(workflow.jobs.refresh.needs).toEqual(["measure", "measure-outdated"]);
});

test("the table is refreshed from whatever was measured, on main alone", () => {
  // The last trigger runs the random order alone and measures nothing.
  const all = [true, true, true, true, false];
  const none = [false, false, false, false, false];
  const sweeps = [true, false, true, false, false];
  // A failed job still uploads what it measured before.
  expect(refreshes({ count: "3", result: "failure" })).toEqual(all);
  expect(refreshes({ count: "3", ref: "refs/heads/feature" })).toEqual(none);
  expect(refreshes({ count: "3", cancelled: true })).toEqual(none);
  expect(refreshes({ count: "0" })).toEqual(sweeps);
  // It failed before it selected a file: nothing was measured.
  for (const count of ["", null]) {
    expect(refreshes({ count, result: "failure" })).toEqual(sweeps);
  }
});

test("a night with no outdated file measures nothing", () => {
  const steps = workflowJobSteps(source, "measure-outdated");
  const stepsRun = (count: string) =>
    steps
      .filter(
        ({ if: condition }) =>
          typeof condition !== "string" ||
          evaluate(
            condition,
            contextOf(
              {
                "steps.outdated.outputs.count": count,
                "steps.outdated.outputs.waiting": "0",
              },
              {},
            ),
          ) !== false,
      )
      .map(({ name }) => name);
  const measuring = ["Measure outdated files", "Upload measurements"];
  const withMeasurements = stepsRun("3");
  expect(withMeasurements).toEqual(expect.arrayContaining(measuring));
  expect(stepsRun("0")).toEqual(
    withMeasurements.filter((name) => !measuring.includes(String(name))),
  );
});

test("the last table is the newest that a run on main of this repository left", () => {
  const root = mkdtempSync(path.join(tmpdir(), "api-test-memory-"));
  try {
    const gh = path.join(root, "gh");
    writeFileSync(
      gh,
      '#!/bin/bash\nif [[ "$1" == api ]]; then printf "%s" "$TEST_ARTIFACTS"; else echo "$3" > "$RUNNER_TEMP/downloaded"; fi\n',
    );
    chmodSync(gh, 0o755);
    const { run } = workflowStepByName(
      workflowJobSteps(source, "refresh"),
      "Fetch the table of the last run",
    );
    const downloaded = (artifacts: readonly unknown[]) => {
      const file = path.join(root, "downloaded");
      rmSync(file, { force: true });
      const result = Bun.spawnSync(["bash", "-c", String(run)], {
        cwd: path.resolve(import.meta.dir, ".."),
        env: {
          ...process.env,
          PATH: `${root}${path.delimiter}${process.env["PATH"] ?? ""}`,
          RUNNER_TEMP: root,
          GITHUB_REPOSITORY: "stella/stella",
          TEST_ARTIFACTS: JSON.stringify({ artifacts }),
        },
      });
      expect(result.exitCode).toBe(0);
      return existsSync(file) ? readFileSync(file, "utf-8").trim() : null;
    };
    const artifact = (
      id: number,
      day: number,
      changes = {},
      expired = false,
    ) => ({
      expired,
      created_at: `2026-10-0${day}T03:10:00Z`,
      workflow_run: {
        id,
        head_branch: "main",
        head_repository_id: 1,
        repository_id: 1,
        ...changes,
      },
    });
    const others = [
      artifact(9, 9, { head_repository_id: 2 }),
      artifact(8, 8, { head_branch: "feature" }),
      artifact(7, 7, {}, true),
    ];
    expect(downloaded([...others, artifact(5, 5), artifact(6, 6)])).toBe("6");
    expect(downloaded(others)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
