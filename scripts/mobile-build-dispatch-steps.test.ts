import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const workflowSchema = v.object({
  jobs: v.record(
    v.string(),
    v.object({
      steps: v.optional(
        v.array(
          v.object({
            name: v.optional(v.string()),
            if: v.optional(v.string()),
            run: v.optional(v.string()),
          }),
        ),
      ),
    }),
  ),
});

const workflow = v.parse(
  workflowSchema,
  Bun.YAML.parse(
    readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf-8"),
  ),
);

test("the Android keyboard step runs on a dispatched tree only when it holds the script", () => {
  const script = "apps/mobile/scripts/test-android-keyboard.sh";
  const step = workflow.jobs["mobile-build"]?.steps?.find(
    (candidate) => candidate.run?.includes(script) === true,
  );

  expect(step?.if).toContain(
    `(github.event_name != 'workflow_dispatch' || hashFiles('${script}') != '')`,
  );
});
