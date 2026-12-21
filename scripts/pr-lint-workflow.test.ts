import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import sources from "../.github/ci-job-classification-sources.json" with { type: "json" };
import { evaluate } from "./github-expression";

const path = ".github/workflows/pr-lint.yml";
const readOnlyJob = v.object({
  if: v.string(),
  permissions: v.optional(v.unknown()),
  steps: v.array(v.unknown()),
});
const workflow = v.parse(
  v.object({
    permissions: v.unknown(),
    jobs: v.object({
      "pr-body-log-lines": readOnlyJob,
      "pr-lint": v.object({ if: v.string(), uses: v.string() }),
    }),
  }),
  Bun.YAML.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf-8")),
);
const body = workflow.jobs["pr-body-log-lines"];
const shared = workflow.jobs["pr-lint"];
const validator = v.parse(
  v.object({ if: v.string(), uses: v.string(), with: v.unknown() }),
  body.steps.at(0),
);

test("fork titles use the pinned shared validator and types without label writes", () => {
  const source = Object.values(sources).find(
    ({ origin }) =>
      shared.uses === `${origin.owner}/${origin.repo}/${path}@${origin.sha}`,
  );
  const reusable = v.parse(
    v.object({
      jobs: v.object({ "pr-lint": v.object({ steps: v.array(v.unknown()) }) }),
    }),
    Bun.YAML.parse(v.parse(v.string(), source?.documents[path])),
  );
  const first = v.parse(
    v.object({ uses: v.string(), with: v.object({ task_types: v.string() }) }),
    reusable.jobs["pr-lint"].steps.at(0),
  );
  expect(body.permissions ?? workflow.permissions).toEqual({});
  expect(validator.uses).toBe(first.uses);
  expect(validator.with).toEqual({ ...first.with, add_label: "false" });
});

test("only same-repository events can start label and assignment actions", () => {
  for (const head of ["org/project", "other/project"]) {
    const fork = head !== "org/project";
    for (const [action, title, label, active] of [
      ["opened", false, "", true],
      ["edited", true, "", true],
      ["edited", false, "", false],
      ["labeled", false, "run-pr-lint", true],
      ["labeled", false, "other", false],
    ] as const) {
      const values = {
        "github.repository": "org/project",
        "github.event.pull_request.head.repo.full_name": head,
        "github.actor": "contributor",
        "github.event.pull_request.user.login": "contributor",
        "github.event.action": action,
        "github.event.changes.title": title,
        "github.event.label.name": label,
      };
      expect(evaluate(`(${body.if}) && (${validator.if})`, { values })).toBe(
        fork && active,
      );
      // The shared workflow handles body-only edits inside the called job.
      expect(evaluate(shared.if, { values })).toBe(
        !fork && (active || action === "edited"),
      );
    }
  }
});
