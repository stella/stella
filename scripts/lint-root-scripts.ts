#!/usr/bin/env bun

import { panic } from "better-result";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import {
  rootScriptLintPaths,
  rootTypeAwareLintCommand,
} from "./root-script-lint";

const files = rootScriptLintPaths(trackedPaths(process.cwd()));
if (files.length === 0) {
  panic("lint-root-scripts: no script files found; refusing to pass vacuously");
}

const generated = Bun.spawnSync([
  "bun",
  "scripts/ci-generated-sources.ts",
  "prepare",
]);
if (generated.exitCode !== 0) {
  process.exit(childExitStatus(generated));
}

const result = Bun.spawnSync(rootTypeAwareLintCommand(files), {
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(childExitStatus(result));
