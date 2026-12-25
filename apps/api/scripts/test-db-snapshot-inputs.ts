import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { isPathInside, repoRelativePath } from "@stll/portable-path";

/** The entry point that builds the snapshot, from the repository root. */
export const SNAPSHOT_BUILDER_PATH =
  "apps/api/scripts/build-pglite-snapshot.ts";

const isCodeFile = (filePath: string) => /\.[cm]?[jt]sx?$/u.test(filePath);

/** Every file the prepared test schema is built from. */
export const snapshotInputPaths = (
  repositoryRoot: string,
  entryPoint: string,
): string[] => {
  const pending = [entryPoint];
  const visited = new Set<string>();
  const canonicalRoot = realpathSync(repositoryRoot);
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (candidate === undefined || !path.isAbsolute(candidate)) {
      continue;
    }
    const canonicalFile = realpathSync(candidate);
    if (
      canonicalFile.split(path.sep).includes("node_modules") ||
      !isPathInside(canonicalRoot, canonicalFile)
    ) {
      // The installed location distinguishes dependency versions even when
      // bun.lock has changed without a matching install in this checkout.
      visited.add(candidate);
      visited.add(canonicalFile);
      continue;
    }
    const filePath = path.join(
      repositoryRoot,
      repoRelativePath(canonicalRoot, canonicalFile),
    );
    if (visited.has(filePath)) {
      continue;
    }
    visited.add(filePath);
    if (!isCodeFile(filePath)) {
      continue;
    }
    const source = readFileSync(filePath, "utf-8").replace(/^#![^\n]*\n/u, "");
    for (const imported of transpiler.scanImports(source)) {
      const resolved = Bun.resolveSync(imported.path, path.dirname(filePath));
      pending.push(resolved);
    }
  }
  const packageManifest = path.join(repositoryRoot, "package.json");
  if (statSync(packageManifest, { throwIfNoEntry: false })?.isFile()) {
    visited.add(packageManifest);
  }
  const patchRoot = path.join(repositoryRoot, "patches");
  if (statSync(patchRoot, { throwIfNoEntry: false })?.isDirectory()) {
    const directories = [patchRoot];
    while (directories.length > 0) {
      const directory = directories.pop();
      if (directory === undefined) {
        continue;
      }
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const filePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          directories.push(filePath);
        } else if (entry.isFile()) {
          visited.add(filePath);
        }
      }
    }
  }

  // pglite-schema.ts reads named migrations and scans the entire migration
  // directory for SQL statements. Hash the directory instead of mirroring
  // its current list of migration names.
  const migrationRoot = path.join(repositoryRoot, "apps/api/drizzle");
  if (statSync(migrationRoot, { throwIfNoEntry: false })?.isDirectory()) {
    const directories = [migrationRoot];
    while (directories.length > 0) {
      const directory = directories.pop();
      if (directory === undefined) {
        continue;
      }
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const filePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          directories.push(filePath);
        } else if (entry.isFile()) {
          visited.add(filePath);
        }
      }
    }
  }
  visited.add(path.join(repositoryRoot, "bun.lock"));
  return [...visited].toSorted();
};
