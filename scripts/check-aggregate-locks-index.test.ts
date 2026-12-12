import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  AGGREGATE_LOCK_BASELINE_PATH,
  parseAggregateLockBaseline,
} from "./check-aggregate-locks.ts";

test("both inventory modes require conflicts to be resolved and staged before counting locks", () => {
  using repo = mkdtempDisposableSync(path.join(tmpdir(), "aggregate-locks-"));
  const cwd = repo.path;
  const env = {
    PATH: process.env["PATH"],
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    TMPDIR: tmpdir(),
    BASE_SHA: "HEAD",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf-8",
      maxBuffer: 1024 * 1024,
    });
  const inventory = (...args: string[]) =>
    Bun.spawnSync(
      [
        process.execPath,
        path.join(import.meta.dir, "check-aggregate-locks.ts"),
        ...args,
      ],
      { cwd, env },
    );
  const file = "ledger entries.ts";
  const edit = (name: string) => {
    writeFileSync(path.join(cwd, file), `${name}.for("update");\n`);
    git("add", file);
    git("commit", "-m", name);
  };
  git("init", "-b", "main");
  git("config", "user.name", "Inventory");
  git("config", "user.email", "inventory@example.org");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(cwd, "payments.ts"), 'payments.for("update");\n');
  git("add", "payments.ts");
  edit("ledger");
  git("switch", "-q", "-c", "incoming");
  edit("incomingLedger");
  git("switch", "-q", "main");
  edit("currentLedger");

  const baseline = path.join(cwd, AGGREGATE_LOCK_BASELINE_PATH);
  mkdirSync(path.dirname(baseline), { recursive: true });
  const clean = inventory("--generate");
  expect(clean.exitCode, clean.stderr.toString()).toBe(0);
  const rows = parseAggregateLockBaseline(readFileSync(baseline, "utf-8"));
  expect(rows.map((row) => [row.file, row.count])).toEqual([
    [file, 1],
    ["payments.ts", 1],
  ]);

  const merge = Bun.spawnSync(["git", "merge", "incoming"], { cwd, env });
  expect(merge.exitCode).toBe(1);
  // The working copy is valid again, but Git still holds all three stages.
  writeFileSync(path.join(cwd, file), git("show", `HEAD:${file}`));
  expect(git("ls-files", "-u").trim().split("\n")).toHaveLength(3);
  for (const args of [["--generate"], []]) {
    const result = inventory(...args);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(
      `Unmerged paths: ${file}. Resolve and stage them first, then re-run`,
    );
  }
});
