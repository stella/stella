import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import { type Context, evaluate, type Value } from "./github-expression";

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
      refresh: v.object({ if: v.string() }),
    }),
  }),
  Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/api-test-memory.yml", import.meta.url),
      "utf-8",
    ),
  ),
);

/** Whether each job runs on main; `count` is what measure-outdated selected. */
const jobsFor = (trigger: Record<string, Value>, count: string) => {
  const context = (values: Record<string, Value>): Context => ({
    values: {
      "github.repository": "stella/stella",
      "github.ref": "refs/heads/main",
      ...trigger,
      ...values,
    },
    // Everything this trigger or a skipped job leaves out.
    fallback: () => null,
    status: { cancelled: false },
  });
  const { measure, "measure-outdated": outdated, refresh } = workflow.jobs;
  const sweep = evaluate(measure.if, context({}));
  const nightly = evaluate(outdated.if, context({}));
  return {
    measure: sweep,
    "measure-outdated": nightly,
    refresh: evaluate(
      refresh.if,
      context({
        "needs.measure.result": sweep === true ? "success" : "skipped",
        "needs.measure-outdated.result":
          nightly === true ? "success" : "skipped",
        ...(nightly === true
          ? { "needs.measure-outdated.outputs.count": count }
          : {}),
      }),
    ),
  };
};

const triggers = [
  ...workflow.on.schedule.map(({ cron }) => ({
    "github.event.schedule": cron,
  })),
  ...workflow.on.workflow_dispatch.inputs.scope.options.map((scope) => ({
    "inputs.scope": scope,
  })),
];

test("every trigger measures in one job, and the table is refreshed from it", () => {
  expect(triggers.map((trigger) => jobsFor(trigger, "3"))).toEqual([
    { measure: true, "measure-outdated": false, refresh: true },
    { measure: false, "measure-outdated": true, refresh: true },
    { measure: true, "measure-outdated": false, refresh: true },
    { measure: false, "measure-outdated": true, refresh: true },
  ]);
});

test("a night with no outdated file refreshes nothing", () => {
  expect(
    triggers
      .map((trigger) => jobsFor(trigger, "0"))
      .filter((jobs) => jobs["measure-outdated"] === true)
      .map(({ refresh }) => refresh),
  ).toEqual([false, false]);
});
