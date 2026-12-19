import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as v from "valibot";

const root = path.resolve(import.meta.dir, "..");

const workflowSchema = v.looseObject({
  jobs: v.looseObject({
    prune: v.looseObject({
      steps: v.array(
        v.looseObject({
          id: v.optional(v.string()),
          run: v.optional(v.string()),
          with: v.optional(v.looseObject({ paths: v.optional(v.string()) })),
        }),
      ),
    }),
  }),
});

const pruneSteps = async () => {
  const workflow = v.parse(
    workflowSchema,
    Bun.YAML.parse(
      await Bun.file(
        path.join(root, ".github/workflows/ratchet-allowances-prune.yml"),
      ).text(),
    ),
  );
  const steps = workflow.jobs.prune.steps;
  const script = steps.find(({ id }) => id === "prune")?.run;
  if (script === undefined) {
    throw new Error("prune step has no script");
  }
  // The signed-commit step stages exactly the pathspec it is given.
  const managedPaths = steps
    .find(({ id }) => id === "removal-pr")
    ?.with?.paths?.trim();
  if (managedPaths === undefined || managedPaths.includes("\n")) {
    throw new Error("removal-pr step must commit one managed pathspec");
  }
  return { script, managedPaths };
};

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

test("prune step leaves removals in the working tree for the managed pathspec", async () => {
  const { script, managedPaths } = await pruneSteps();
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
    expect(git(dir, "init", "-q").exitCode).toBe(0);
    expect(git(dir, "add", ".").exitCode).toBe(0);
    const commit = git(
      dir,
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "-qm",
      "fixture",
    );
    expect(commit.exitCode).toBe(0);

    const output = path.join(dir, ".output");
    const run = Bun.spawnSync(["bash", "-c", script], {
      cwd: dir,
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: dir,
        GITHUB_STEP_SUMMARY: path.join(dir, ".summary"),
      },
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(0);
    expect(await Bun.file(output).text()).toContain("changed=true");

    // refresh-pr-decision.sh compares the working tree with the index.
    expect(
      git(dir, "diff", "--name-only", "--", managedPaths).stdout.trim(),
    ).toBe("scripts/ratchet-allowances/example.json");
    // The commit step stages the managed pathspec itself.
    const add = git(dir, "add", "--all", "--", managedPaths);
    expect(add.exitCode).toBe(0);
    expect(git(dir, "diff", "--cached", "--name-status").stdout.trim()).toBe(
      "D\tscripts/ratchet-allowances/example.json",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
