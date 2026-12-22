#!/usr/bin/env bun

// After a registry export, the committed connect weight files must be the ones
// it wrote. A new tool's file is untracked, which `git diff` does not see.

import { panic } from "better-result";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { MCP_CONNECT_WEIGHT_DIRECTORY } from "../packages/scripts/src/generated-files";

const result = spawnSync(
  "git",
  [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    MCP_CONNECT_WEIGHT_DIRECTORY,
  ],
  {
    cwd: path.resolve(import.meta.dirname, ".."),
    encoding: "utf-8",
    maxBuffer: 2 ** 30,
  },
);
if (result.error !== undefined || result.status !== 0) {
  panic(
    `git status failed: ${result.error?.message ?? (result.stderr || String(result.status))}`,
  );
}
if (result.stdout !== "") {
  process.stderr.write(
    `Connect weight files differ from the commit; run bun run codegen in packages/cli and commit them:\n${result.stdout}`,
  );
  process.exitCode = 1;
}
