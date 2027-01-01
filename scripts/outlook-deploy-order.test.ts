import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const workflow: unknown = Bun.YAML.parse(
  await readFile(
    path.join(
      import.meta.dirname,
      "../.github/workflows/deploy-outlook-addin.yml",
    ),
    "utf-8",
  ),
);
const COVERED = "Check whether a newer deploy covers this one";
const steps = workflowJobSteps(workflow, "deploy-production");
const { run: coveredScript } = v.parse(
  v.object({ run: v.string() }),
  workflowStepByName(steps, COVERED),
);

const OLDER = "a".repeat(40);
const NEWER = "b".repeat(40);

let root = "";
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "outlook-deploy-order-"));
  await mkdir(path.join(root, "bin"));
  await mkdir(path.join(root, "scripts"));
  // The step retries through these two scripts and reads main and the scope
  // through git and bun; each answers what the test names.
  const files = {
    "scripts/retry.sh": '#!/usr/bin/env bash\n"$@"\n',
    "scripts/prefetch-comparison-objects.sh": "#!/usr/bin/env bash\n",
    "bin/git":
      '#!/usr/bin/env bash\n[[ "$1" == fetch ]] && exit "$FAKE_FETCH"\necho "$FAKE_MAIN"\n',
    "bin/bun":
      '#!/usr/bin/env bash\n[[ "$*" == *"--base $GITHUB_SHA --head $FAKE_MAIN" ]] || exit 9\necho "$FAKE_AFFECTED"\n',
  };
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(root, name), content);
    await chmod(path.join(root, name), 0o755);
  }
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const covered = async ({
  main,
  affected = "true",
  fetch = "0",
}: {
  main: string;
  affected?: string;
  fetch?: string;
}) => {
  const output = path.join(root, "output");
  await writeFile(output, "");
  const run = Bun.spawn(["bash", "-eo", "pipefail", "-c", coveredScript], {
    env: {
      PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      GITHUB_WORKSPACE: root,
      GITHUB_OUTPUT: output,
      GITHUB_SHA: OLDER,
      FAKE_MAIN: main,
      FAKE_AFFECTED: affected,
      FAKE_FETCH: fetch,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  expect(await run.exited).toBe(0);
  return (await readFile(output, "utf-8")).trim();
};

describe("Outlook add-in deploy order", () => {
  test("production needs only the build and checks for a newer deploy itself", () => {
    const { jobs } = v.parse(
      v.object({
        jobs: v.object({
          "deploy-production": v.object({
            needs: v.string(),
            if: v.optional(v.string()),
          }),
        }),
      }),
      workflow,
    );
    expect(jobs["deploy-production"]).toEqual({ needs: "build" });
    const check = steps.findIndex((step) => step["name"] === COVERED);
    expect(check).toBeGreaterThan(-1);
    expect(steps[check]?.["id"]).toBe("covered");
    const after = steps.slice(check + 1);
    expect(after.length).toBeGreaterThan(0);
    for (const step of after) {
      expect(step["if"], String(step["name"])).toBe(
        "steps.covered.outputs.covered != 'true'",
      );
    }
  });

  test("an older build publishes nothing once main has a newer add-in", async () => {
    expect(await covered({ main: NEWER })).toBe("covered=true");
  });

  test("the newest add-in build is published", async () => {
    expect(await covered({ main: OLDER })).toBe("covered=false");
    expect(await covered({ main: NEWER, affected: "false" })).toBe(
      "covered=false",
    );
  });

  test("an unreadable main leaves the refusal to the deploy side", async () => {
    expect(await covered({ main: NEWER, fetch: "1" })).toBe("covered=false");
  });
});
