import { deletedPaths, workingTreePaths } from "./git-tracked-paths";

// Ignored build outputs can be replaced by concurrent generators. Git owns the
// source inventory, including new local files and tracked generated sources.
export const workspaceSources = (directory: string) => {
  const pathspecs = ["apps", "packages"];
  const deleted = new Set(deletedPaths(directory, { pathspecs }));
  return workingTreePaths(directory, { pathspecs }).filter(
    (file) =>
      !deleted.has(file) && /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u.test(file),
  );
};
