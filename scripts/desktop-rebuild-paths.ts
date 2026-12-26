// The paths whose change makes a release build the desktop, read from the
// script that decides it. Runs without an install: a release gate imports this.

import { readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "../packages/portable-path/src/index";

const DESKTOP_REBUILD_PATHS_OWNER = "scripts/detect-desktop-release-changes.sh";
const REBUILD_PATHS_BLOCK = /^rebuild_paths=\(\n([\s\S]*?)^\)$/mu;
const QUOTED_PATH = /^\s*"([^"]+)"$/u;

export class DesktopRebuildPathsError extends Error {
  readonly _tag = "DesktopRebuildPathsError";

  constructor(message: string) {
    super(message);
    this.name = "DesktopRebuildPathsError";
  }
}

const readOwner = (rootDir: string): string => {
  try {
    return readFileSync(
      path.join(rootDir, DESKTOP_REBUILD_PATHS_OWNER),
      "utf-8",
    );
  } catch (error) {
    throw new DesktopRebuildPathsError(
      `cannot read ${DESKTOP_REBUILD_PATHS_OWNER}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

/** The paths whose change makes a release build the desktop. */
export const readDesktopRebuildPaths = (rootDir: string): readonly string[] => {
  const block = REBUILD_PATHS_BLOCK.exec(readOwner(rootDir))?.at(1);
  const paths = (block ?? "")
    .split("\n")
    .flatMap((line) => QUOTED_PATH.exec(line)?.at(1) ?? []);
  if (paths.length === 0) {
    throw new DesktopRebuildPathsError(
      `${DESKTOP_REBUILD_PATHS_OWNER} declares no rebuild_paths`,
    );
  }
  return paths;
};

type FilesOutsideRebuildPathsOptions = {
  readonly rootDir: string;
  /** Absolute paths of the files a desktop bundle is made from. */
  readonly files: Iterable<string>;
};

/**
 * The bundled files a release would not rebuild the desktop for, relative to
 * the repository. Installed packages are left out: the lockfile is not a
 * rebuild path. A file outside the repository is always reported.
 */
export const filesOutsideRebuildPaths = ({
  files,
  rootDir,
}: FilesOutsideRebuildPathsOptions): readonly string[] => {
  const rebuildPaths = readDesktopRebuildPaths(rootDir);
  const outside = new Set<string>();
  for (const file of files) {
    const relative = repoRelativePath(rootDir, file);
    if (relative.split("/").includes("node_modules")) {
      continue;
    }
    const isListed = rebuildPaths.some(
      (entry) =>
        relative === entry ||
        (entry.endsWith("/") && relative.startsWith(entry)),
    );
    if (!isListed) {
      outside.add(relative);
    }
  }
  return [...outside].toSorted();
};
