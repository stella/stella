import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import {
  repositoryGitEnv,
  workingTreePaths,
} from "../../scripts/src/git-tracked-paths";
import { rejectionOf } from "./rejection";

const ROOT = path.join(import.meta.dir, "../../..");
// The room store hands every persisted snapshot to the loader, which refuses
// a room the canonical engine cannot open.
const OWNER = "apps/api/src/lib/folio-collab-rooms.ts";
const LOAD = "loadPersistedFolioSnapshot(";

const sourceFiles = (root: string): string[] =>
  workingTreePaths(root, { pathspecs: ["apps"] })
    .filter(
      (file) =>
        !path.basename(file).includes(".test.") && /\.tsx?$/u.test(file),
    )
    .toSorted()
    .map((file) => path.join(root, file));

const loadSites = async (root: string, sources: readonly string[]) => {
  const rawLoadSites: string[] = [];
  for (const sourcePath of sources) {
    const source = await Bun.file(sourcePath).text();
    if (source.includes(LOAD)) {
      rawLoadSites.push(repoRelativePath(root, sourcePath));
    }
  }
  return rawLoadSites;
};

test("persisted Folio snapshots can only enter through the load owner", async () => {
  expect(await loadSites(ROOT, sourceFiles(ROOT))).toEqual([OWNER]);
});

test("the load-owner scan ignores temporary trees but rejects real extra owners and unreadable sources", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "folio-source-inventory-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: repositoryGitEnv(),
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  const writeSite = (file: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${LOAD}{ snapshotBytes });\n`);
  };
  try {
    git("init", "--quiet", "--template=");
    const tracked = "apps/new.test.client/src/extra-owner.tsx";
    const untracked = "apps/web/src/untracked.ts";
    const temporaryTree = "apps/landing/.base-check-fixture";
    writeSite(OWNER);
    writeSite(tracked);
    git("add", "--", OWNER, tracked);
    writeFileSync(
      path.join(root, ".gitignore"),
      `apps/landing/.base-check-*/\n${tracked}\n`,
    );
    writeSite(untracked);
    writeSite(`${temporaryTree}/src/copied-owner.ts`);

    // Check tracked and untracked sites in one inventory. A temporary tree
    // may disappear between listing the sources and opening them.
    const sources = sourceFiles(root);
    rmSync(path.join(root, temporaryTree), { recursive: true });
    expect(await loadSites(root, sources)).toEqual([OWNER, tracked, untracked]);

    rmSync(path.join(root, tracked));
    expect(await rejectionOf(loadSites(root, sources))).toMatchObject({
      code: "ENOENT",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
