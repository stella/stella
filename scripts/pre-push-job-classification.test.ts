import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { writeClassificationFixtureInputs } from "./ci-job-classification/test-fixtures";

const SCRIPT = path.join(import.meta.dir, "pre-push-job-classification.sh");
const WORKFLOW = ".github/workflows/ci.yml";
// A fetch from this remote fails at once, as it does without a network.
const UNREACHABLE = "https://127.0.0.1:9/unreachable.git";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// Hooks export GIT_DIR and similar selectors; none may reach the fixtures.
const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("GIT_") && !name.startsWith("GITHUB_"),
    ),
  ),
  RETRY_DELAYS_SECONDS: "0",
};

const spawn = (
  cwd: string,
  command: readonly string[],
  extra: Record<string, string> = {},
) => {
  const result = Bun.spawnSync([...command], {
    cwd,
    env: { ...environment, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

const git = (cwd: string, ...args: string[]) => {
  const result = spawn(cwd, [
    "git",
    "-c",
    "user.name=Classification Test",
    "-c",
    "user.email=classification-test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim();
};

/** A blobless clone of a branch that changed a workflow main still has. */
const blobless = () => {
  const root = mkdtempSync(path.join(tmpdir(), "pre-push-classification-"));
  roots.push(root);
  const origin = path.join(root, "origin");
  mkdirSync(origin);
  git(origin, "init", "--quiet", "--initial-branch=main");
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  writeClassificationFixtureInputs(origin);
  writeFileSync(path.join(origin, WORKFLOW), "jobs: {check: {steps: []}}\n");
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "base");
  git(origin, "checkout", "--quiet", "-b", "feature");
  writeFileSync(path.join(origin, WORKFLOW), "jobs: {renamed: {steps: []}}\n");
  git(origin, "commit", "--quiet", "-am", "change");
  const clone = path.join(root, "clone");
  git(
    root,
    "clone",
    "--quiet",
    "--filter=blob:none",
    "--branch=feature",
    `file://${origin}`,
    clone,
  );
  return clone;
};

const lacksBaseWorkflow = (clone: string) =>
  spawn(clone, ["git", "cat-file", "-e", `origin/main:${WORKFLOW}`], {
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  }).exitCode !== 0;

const prePush = (clone: string, extra: Record<string, string> = {}) =>
  spawn(clone, ["bash", SCRIPT], extra);

test("the hook fetches the base files a partial clone lacks, then needs no network", () => {
  const clone = blobless();
  expect(lacksBaseWorkflow(clone)).toBe(true);
  const fetched = prePush(clone);
  expect(fetched.exitCode, fetched.stderr).toBe(0);
  expect(fetched.stdout).toContain("Classified 1 workflows");
  expect(lacksBaseWorkflow(clone)).toBe(false);

  git(clone, "remote", "set-url", "origin", UNREACHABLE);
  const local = prePush(clone);
  expect(local.exitCode, local.stderr).toBe(0);
  expect(local.stdout).toContain("Classified 1 workflows");
});

test("without a network, the hook stops before the check and says what to do", () => {
  const clone = blobless();
  git(clone, "remote", "set-url", "origin", UNREACHABLE);
  const refused = prePush(clone);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain(
    "Next: check that `git ls-remote origin HEAD` works, then push again.",
  );
  expect(refused.stdout).not.toContain("Classified");
});

// Git before 2.45 rejects the option and ignores the variable.
test("the hook fetches and checks through an older Git", () => {
  const clone = blobless();
  const bin = path.join(clone, "..", "bin");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "git"),
    `#!/usr/bin/env bash
unset GIT_NO_LAZY_FETCH
for argument in "$@"; do
  if [[ "$argument" == --no-lazy-fetch ]]; then
    echo "unknown option: --no-lazy-fetch" >&2
    exit 129
  fi
done
exec "${Bun.which("git") ?? "git"}" "$@"
`,
    { mode: 0o755 },
  );
  const older = {
    PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
  };
  const fetched = prePush(clone, older);
  expect(fetched.exitCode, fetched.stderr).toBe(0);
  expect(fetched.stdout).toContain("Classified 1 workflows");
  expect(lacksBaseWorkflow(clone)).toBe(false);
});
