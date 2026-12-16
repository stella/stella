import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { AUDIT_MUTATION_LEDGER_REL } from "./audit-mutation-ledger-scope.ts";
import { checkAuditMutationMembership } from "./check-audit-mutation-ledger.ts";
import { ledgerGitEnv } from "./ledger-membership.ts";

// The guard against a real repository: a branch that moves a file keeps the
// rows the base budgets for it, and still cannot add a write while doing so.

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const GIT_ENV = {
  ...ledgerGitEnv(),
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
};

const ORIGINAL = "apps/api/src/lib/alerts.ts";
const MOVED = "apps/api/src/lib/alerts/alerts.ts";
const SOURCE =
  "export const insertAlerts = async (db) => {\n  await db.insert(alerts).values([]);\n};\n";

const row = (file: string, writes: Record<string, number>) => ({
  id: `${file}::insertAlerts`,
  writes,
  reason: "Fixture write outside handlers.",
});

test("a moved file keeps its rows but cannot add a write", () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "audit-mutation-move-"));
  directories.push(repoRoot);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: repoRoot,
      env: GIT_ENV,
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const writeLedger = (rows: ReturnType<typeof row>[]) => {
    writeFileSync(
      path.join(repoRoot, AUDIT_MUTATION_LEDGER_REL),
      JSON.stringify(rows),
    );
  };
  git("init", "--quiet", "--initial-branch=main");
  mkdirSync(path.join(repoRoot, path.dirname(MOVED)), { recursive: true });
  mkdirSync(path.join(repoRoot, path.dirname(AUDIT_MUTATION_LEDGER_REL)), {
    recursive: true,
  });
  writeFileSync(path.join(repoRoot, ORIGINAL), SOURCE);
  writeLedger([row(ORIGINAL, { "insert:alerts": 1 })]);
  git("add", ".");
  git("commit", "--quiet", "--no-verify", "-m", "base");
  const base = git("rev-parse", "HEAD");

  renameSync(path.join(repoRoot, ORIGINAL), path.join(repoRoot, MOVED));
  git("add", "-A");
  const check = (rows: ReturnType<typeof row>[]) => {
    writeLedger(rows);
    return checkAuditMutationMembership({
      repoRoot,
      args: ["--base", base],
      log: () => {},
      error: () => {},
    });
  };

  expect(check([row(MOVED, { "insert:alerts": 1 })])).toBe(0);
  expect(check([row(MOVED, { "insert:alerts": 2 })])).toBe(1);
  expect(check([row(MOVED, { "insert:alerts": 1, "update:alerts": 1 })])).toBe(
    1,
  );
});
