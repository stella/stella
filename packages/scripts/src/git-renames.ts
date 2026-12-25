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

/**
 * Added plus removed lines per current path, from
 * `git diff -z --numstat --find-renames` output. An entry reads added, removed
 * and path, separated by tabs; a move leaves the path empty and names the old
 * and the new one after it. Git counts no lines in a binary file and prints `-`.
 */
export const parseGitChangedLines = (output: string): Map<string, number> => {
  const fields = output.split("\u0000").filter((field) => field !== "");
  const lines = new Map<string, number>();
  for (let index = 0; index < fields.length;) {
    const [added = "", removed = "", ...rest] = (fields[index] ?? "").split(
      "\t",
    );
    const path = rest.join("\t");
    const current = path === "" ? fields[index + 2] : path;
    if (current !== undefined) {
      lines.set(
        current,
        added === "-"
          ? 0
          : Number.parseInt(added, 10) + Number.parseInt(removed, 10),
      );
    }
    index += path === "" ? 3 : 1;
  }
  return lines;
};

/** The arguments that list files moved between `base` and the working tree. */
export const gitRenameArguments = (base: string) => [
  "diff",
  "-z",
  "--name-status",
  "--find-renames",
  base,
];
