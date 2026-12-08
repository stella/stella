/** A tracked file Git reports moved. */
export type FileRename = { from: string; to: string };

/**
 * Renames in `git diff -z --name-status --find-renames` output. A rename or
 * copy reads `R<score>`/`C<score>`, old path, new path; every other status
 * reads status, path. Copies are not moves, so they are skipped.
 */
export const parseGitRenames = (output: string): FileRename[] => {
  const fields = output.split("\u0000").filter((field) => field !== "");
  const renames: FileRename[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = fields[index + 1];
      const to = fields[index + 2];
      if (status.startsWith("R") && from !== undefined && to !== undefined) {
        renames.push({ from, to });
      }
      index += 3;
    } else {
      index += 2;
    }
  }
  return renames;
};

/** The arguments that list files moved between `base` and the working tree. */
export const gitRenameArguments = (base: string) => [
  "diff",
  "-z",
  "--name-status",
  "--find-renames",
  base,
];
