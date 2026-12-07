import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as v from "valibot";

const root = path.resolve(import.meta.dir, "..");
const MANAGED_PATHS = "scripts/ratchet-allowances/*.json";

const workflowSchema = v.looseObject({
  jobs: v.looseObject({
    prune: v.looseObject({
      steps: v.array(
        v.looseObject({
          id: v.optional(v.string()),
          run: v.optional(v.string()),
        }),
      ),
    }),
  }),
});

const pruneScript = async () => {
  const workflow = v.parse(
    workflowSchema,
    Bun.YAML.parse(
      await Bun.file(
        path.join(root, ".github/workflows/ratchet-allowances-prune.yml"),
      ).text(),
    ),
  );
  const script = workflow.jobs.prune.steps.find(
    ({ id }) => id === "prune",
  )?.run;
  if (script === undefined) {
    throw new Error("prune step has no script");
  }
  return script;
};

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

test("prune step leaves removals in the working tree for the managed pathspec", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ratchet-prune-"));
  try {
    await mkdir(path.join(dir, "scripts/ratchet-allowances"), {
      recursive: true,
    });
    await writeFile(
      path.join(dir, "scripts/ratchet-allowances/example.json"),
      "{}\n",
    );
    await writeFile(path.join(dir, "README.md"), "fixture\n");
    git(dir, "init", "-q");
    git(dir, "add", ".");
    git(
      dir,
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "-qm",
      "fixture",
    );

    const output = path.join(dir, ".output");
    const run = Bun.spawnSync(["bash", "-c", await pruneScript()], {
      cwd: dir,
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: output,
      },
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(0);
    expect(await Bun.file(output).text()).toContain("changed=true");

    // refresh-pr-decision.sh compares the working tree with the index.
    expect(
      git(dir, "diff", "--name-only", "--", MANAGED_PATHS).stdout.trim(),
    ).toBe("scripts/ratchet-allowances/example.json");
    // The commit step stages the managed pathspec itself.
    const add = git(dir, "add", "--all", "--", MANAGED_PATHS);
    expect(add.exitCode).toBe(0);
    expect(git(dir, "diff", "--cached", "--name-status").stdout.trim()).toBe(
      "D\tscripts/ratchet-allowances/example.json",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
