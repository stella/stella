import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import {
  annotations,
  repeatedTests,
  report,
  specsToRepeat,
} from "./repeat-changed-specs";

const root = path.resolve(import.meta.dir, "..");

test("only changed specs of the general suite are repeated", () => {
  expect(
    specsToRepeat([
      "apps/web/e2e/specs/b.spec.ts",
      "apps/web/e2e/specs/a.spec.ts",
      "apps/web/e2e/specs/route-smoke.spec.ts",
      "apps/web/e2e/specs/heap-growth-canary.spec.ts",
      "apps/web/e2e/specs/docked-chat-geometry.spec.ts",
      "apps/web/e2e/core/chat.spec.ts",
      "apps/web/e2e/helpers/docx.ts",
      "apps/web/src/a.test.ts",
    ]),
  ).toEqual(["e2e/specs/a.spec.ts", "e2e/specs/b.spec.ts"]);
});

// The shape of Playwright's JSON report: one `tests` entry per repetition.
const attempt = (status: string, message?: string) => ({
  results: [{ status, errors: message === undefined ? [] : [{ message }] }],
});
const spec = (title: string, ...tests: ReturnType<typeof attempt>[]) => ({
  title,
  file: "a.spec.ts",
  line: 3,
  tests,
});
const results = {
  suites: [
    {
      title: "a.spec.ts",
      specs: [spec("cut off", attempt("passed"), attempt("interrupted"))],
      suites: [
        {
          title: "group",
          specs: [
            spec("steady", attempt("passed"), attempt("passed")),
            spec(
              "unsteady",
              attempt("passed"),
              attempt("timedOut", "\u001B[31mToo late\u001B[39m\nseed 7, 100%"),
            ),
            spec("broken", attempt("failed", "no"), attempt("failed", "no")),
            spec("skipped", attempt("skipped")),
          ],
        },
      ],
    },
  ],
};

describe("the report", () => {
  test("counts finished attempts and tells an unsteady test from a broken one", () => {
    const text = report(repeatedTests(results)).join("\n");
    expect(text).toContain(
      "4 tests ran at least 1 times each; 2 failed at least once. 1 were skipped or cut off by the time limit.",
    );
    expect(text).toContain("### group › unsteady");
    expect(text).toContain(
      "`a.spec.ts:3` failed in attempt 2 of 2. It passes and fails on the same code",
    );
    expect(text).toContain("Too late\nseed 7, 100%");
    expect(text).toContain(
      "failed in attempt 1, 2 of 2. It failed every time.",
    );
    expect(text).not.toContain("steady\n\n`a.spec.ts:3` failed in attempt  ");
  });

  test("warns once for each failed test and never as an error", () => {
    expect(annotations(repeatedTests(results))).toEqual([
      "::warning title=Browser test failed when repeated::a.spec.ts:3 group › unsteady: attempt 2 of 2. Too late",
      "::warning title=Browser test failed when repeated::a.spec.ts:3 group › broken: attempt 1, 2 of 2. no",
    ]);
  });

  test("says so when the specs did not run", () => {
    expect(report(undefined).join("\n")).toContain("The specs did not run");
  });
});

const workflowSchema = v.object({
  on: v.looseObject({}),
  jobs: v.record(
    v.string(),
    v.looseObject({ steps: v.array(v.looseObject({ name: v.string() })) }),
  ),
});
const workflow = async (name: string) =>
  v.parse(
    workflowSchema,
    Bun.YAML.parse(
      await Bun.file(path.join(root, ".github/workflows", name)).text(),
    ),
  );

test("the workflow decides nothing: a pull request only, and no failed test fails it", async () => {
  const { on, jobs } = await workflow("repeat-changed-specs.yml");
  expect(Object.keys(on)).toEqual(["pull_request"]);
  const steps = new Map(jobs["repeat"]?.steps.map((step) => [step.name, step]));
  for (const name of [
    "Setup production browser stack",
    "Repeat the changed specs",
  ]) {
    expect(steps.get(name)?.["continue-on-error"], name).toBe(true);
  }
});
