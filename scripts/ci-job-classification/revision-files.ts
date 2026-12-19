import {
  gitIn,
  readRevisionFiles,
  withoutLazyFetch,
} from "../../packages/scripts/src/git-objects";
import { AdmissionError } from "./yaml";

/** Classification git reads fail on content this clone lacks; none fetches. */
export const offlineGit = (root: string) => withoutLazyFetch(gitIn(root));

export const gitText = (root: string, args: string[]) => {
  const result = offlineGit(root)(args);
  if (result.type === "failed") {
    throw new AdmissionError({
      message: result.detail || `git ${args.join(" ")} failed`,
    });
  }
  return new TextDecoder().decode(result.output);
};

// One batched read serves every requested file at a revision. A `git show`
// per file costs a process and a repository open each, which made reading the
// ~1,000 decision files at a base revision take minutes.
// Returns only the files that exist; a missing file is absent from the map.
// Content this clone lacks fails.
export const readFilesAtRevision = (
  root: string,
  revision: string,
  files: readonly string[],
): Map<string, string> => {
  const read = readRevisionFiles({
    revision,
    files,
    runGit: gitIn(root),
    missingObjects: "fail",
  });
  if (read.type === "failed") {
    throw new AdmissionError({ message: read.detail });
  }
  const decoder = new TextDecoder();
  return new Map(
    [...read.contents].map(([file, bytes]) => [file, decoder.decode(bytes)]),
  );
};
