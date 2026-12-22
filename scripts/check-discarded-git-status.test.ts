// Runs the guard itself in a repository, so its scope comes from a real diff.
import { afterAll, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  commitFiles,
  createOrigin,
  runIn,
} from "./blobless-clone.test-support";
import type { GuardRollout } from "./guard-rollout-policy";

const REPO_ROOT = path.dirname(import.meta.dirname);
// The guard finds its repository from its own path, so it runs from a copy.
const GUARD_SOURCES = [
  "packages/portable-path/src/index.ts",
  "packages/scripts/src/git-tracked-paths.ts",
  "scripts/canonical-base.ts",
  "scripts/check-discarded-git-status.ts",
  "scripts/check-standalone-negated-shell.ts",
  "scripts/guard-rollout-policy.ts",
  "scripts/guard-rollouts.ts",
];
// These fixtures exercise changed-line admission even after the live guard
// graduates to the full repository.
const ROLLOUT = {
  id: "no-discarded-git-status",
  type: "changed-lines",
  expiresAt: "2026-12-26T00:00:00.000Z",
  check: ["bun", "scripts/check-discarded-git-status.ts"],
} as const satisfies GuardRollout;
const WORKFLOW = ".github/workflows/fixture.yml";
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

/** Commits `before`, then `after`, and runs the guard against the first. */
const guard = (
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
  scope = "",
) => {
  const root = mkdtempSync(path.join(tmpdir(), "discarded-git-status-"));
  roots.push(root);
  const origin = createOrigin(root);
  for (const file of GUARD_SOURCES) {
    const destination = path.join(origin, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, file), destination);
  }
  // Beside the repository, where module resolution still finds it.
  symlinkSync(
    path.join(REPO_ROOT, "node_modules"),
    path.join(root, "node_modules"),
  );
  const base = commitFiles(origin, {
    ...before,
    [`scripts/guard-rollouts/${ROLLOUT.id}.json`]: JSON.stringify(ROLLOUT),
  });
  commitFiles(origin, after);
  return runIn(origin, ["bun", "--no-env-file", ROLLOUT.check[1]], {
    RATCHET_BASE_REF: base,
    STELLA_GUARD_SCOPE: scope,
  });
};

// A merge key copies the `run` key, so its steps cannot be mapped to lines.
const unreadable = (last: string) =>
  `jobs:\n  a:\n    steps:\n      - &fetch\n        run: echo fetch\n      - <<: *fetch\n${last}`;

test("an unreadable workflow is reported whenever the file changes", () => {
  const before = { [WORKFLOW]: unreadable("        name: Again\n") };
  for (const after of [
    unreadable("        name: Renamed\n"),
    // Lines were only removed, so the diff adds none.
    unreadable(""),
  ]) {
    const changed = guard(before, { [WORKFLOW]: after });
    expect(changed.exitCode, changed.stderr).toBe(1);
    expect(changed.stderr).toContain(`${WORKFLOW}: run values do not map`);
  }
});

test("an unchanged unreadable workflow is reported in the full scope only", () => {
  const before = { [WORKFLOW]: unreadable("        name: Again\n") };
  const after = { "file.txt": "changed\n" };
  const unchanged = guard(before, after);
  expect(unchanged.exitCode, unchanged.stderr).toBe(0);
  expect(unchanged.stderr).toBe("");
  const full = guard(before, after, ROLLOUT.id);
  expect(full.exitCode, full.stderr).toBe(1);
  expect(full.stderr).toContain(`${WORKFLOW}: run values do not map`);
});

test("a discarded Git read is reported on changed lines only", () => {
  const read = '[[ -n "$(git tag)" ]]\n';
  const result = guard(
    { "scripts/fixture.sh": read },
    { "scripts/fixture.sh": `${read}true\n${read}` },
  );
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.stderr).toContain("scripts/fixture.sh:3: a failed Git read");
  expect(result.stderr).not.toContain("scripts/fixture.sh:1:");
});

test("a Git read added inside an unchanged construct is reported", () => {
  for (const construct of [
    (command: string) =>
      `while read -r a; do :; done < <(\n  ${command}\n  true\n)\n`,
    (command: string) => `read -r a <<< "$(\n  ${command}\n)"\n`,
    (command: string) => `[ -n "$(\n  ${command}\n)" ]\n`,
    (command: string) => `[[ -n x &&\n  -n "$(\n  ${command}\n)" ]]\n`,
    // The nested read starts on the same line as the construct around it.
    (command: string) => `[[ -n "$(echo "$(git tag)"\n  ${command}\n)" ]]\n`,
  ]) {
    const file = "scripts/fixture.sh";
    const before = { [file]: `${construct("echo a")}true\n` };
    const added = guard(before, { [file]: `${construct("git tag")}true\n` });
    expect(added.exitCode, construct("git tag")).toBe(1);
    expect(added.stderr).toContain("a failed Git read");
    // A change after the construct does not concern it.
    const outside = guard(
      { [file]: `${construct("git tag")}true\n` },
      { [file]: `${construct("git tag")}false\n` },
    );
    expect(outside.exitCode, outside.stderr).toBe(0);
  }
});
