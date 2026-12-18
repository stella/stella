#!/usr/bin/env bun
// Type-aware oxlint over only the files changed vs origin/main (plus the working
// tree) instead of the whole app.
//
// Why: `bun run lint` type-checks every file under apps/web + packages and takes
// ~7 min / ~5 GB on the web app. A typical change touches a handful of files,
// which lints in seconds (measured: one web file ≈ 3 s vs ≈ 408 s full). Use this
// in the local edit loop; CI still runs the full `lint`.
//
// Measured 2026-08-04: full web type-aware lint ≈ 408 s / 4.5 GB; single file ≈ 3 s.

import { $ } from "bun";
import { existsSync } from "node:fs";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import { untrackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { lintCommand } from "./lint-command";
import { isChangedLintPath } from "./lint-paths";

const mergeBase = (
  await $`git merge-base origin/main HEAD`.quiet().nothrow()
).stdout
  .toString()
  .trim();
const base = mergeBase || "origin/main";

const [committed, worktree] = await Promise.all([
  $`git diff --name-only --diff-filter=ACMR ${base}...HEAD`.quiet().nothrow(),
  $`git diff --name-only --diff-filter=ACMR HEAD`.quiet().nothrow(),
]);

for (const { exitCode, stderr } of [committed, worktree]) {
  if (exitCode !== 0) {
    console.error(
      `lint:changed: cannot list the files changed since ${base}: ${stderr.toString().trim()}\nRun \`git fetch origin main\`, then lint again.`,
    );
    process.exit(1);
  }
}

const files = [
  ...new Set(
    [
      ...[committed, worktree]
        .flatMap((r) => r.stdout.toString().split("\n"))
        .map((f) => f.trim()),
      ...untrackedPaths(process.cwd()),
    ]
      .filter((f) => f !== "" && isChangedLintPath(f))
      .filter((f) => existsSync(f)),
  ),
];

if (files.length === 0) {
  console.log("lint:changed — no changed lintable files vs origin/main");
  process.exit(0);
}

console.log(`lint:changed — ${files.length} changed file(s), type-aware:`);
for (const f of files) {
  console.log(`  ${f}`);
}

const generated = await $`bun --cwd=packages/cli run codegen:runtime`.nothrow();
if (generated.exitCode !== 0) {
  process.exit(childExitStatus(generated));
}

const result = await $`${lintCommand({ typeCheck: false }, files)}`.nothrow();

process.exit(childExitStatus(result));
