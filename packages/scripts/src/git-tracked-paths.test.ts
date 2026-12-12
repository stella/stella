import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  repositoryGitEnv,
  trackedPaths,
  untrackedPaths,
} from "./git-tracked-paths";

/** A repository holding one tracked and one untracked file. */
const createRepository = (tracked: string, untracked: string) => {
  const root = mkdtempSync(path.join(tmpdir(), "tracked-paths-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: repositoryGitEnv(),
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git("init", "-q", "--template=", "-b", "main");
  writeFileSync(path.join(root, tracked), "tracked\n");
  writeFileSync(path.join(root, untracked), "untracked\n");
  git("add", tracked);
  return root;
};

test("selectors a hook exports for another repository never redirect the inventory", () => {
  const own = createRepository("own.ts", "own-new.ts");
  const other = createRepository("other.ts", "other-new.ts");
  try {
    // What a hook run from `other` exports.
    const hookEnv = {
      ...process.env,
      GIT_DIR: path.join(other, ".git"),
      GIT_WORK_TREE: other,
      GIT_INDEX_FILE: path.join(other, ".git", "index"),
    };
    expect(trackedPaths(own, { env: hookEnv })).toEqual(["own.ts"]);
    expect(untrackedPaths(own, { env: hookEnv })).toEqual(["own-new.ts"]);
  } finally {
    rmSync(own, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("the repository environment keeps everything but Git's selectors", () => {
  expect(
    repositoryGitEnv({
      PATH: "/usr/bin",
      GIT_DIR: "/elsewhere/.git",
      GIT_WORK_TREE: "/elsewhere",
      GIT_INDEX_FILE: "/elsewhere/.git/index",
      GIT_OBJECT_DIRECTORY: "/elsewhere/.git/objects",
      UNSET: undefined,
    }),
  ).toEqual({ PATH: "/usr/bin" });
});
