// Also loaded before dependency installation and from source-only archives.
import { fail as panic } from "node:assert";
import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";

export const GIT_LIST_FILES = "ls-files";

type PathOptions = {
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  pathspecs?: readonly string[];
  onFailure?: (message: string) => never;
};

export class GitInventoryError extends Error {
  override name = "GitInventoryError";
}

export class UnmergedPathsError extends GitInventoryError {
  override name = "UnmergedPathsError";
  readonly paths: string[];
  constructor(paths: string[]) {
    super(
      `Unmerged paths: ${paths.join(", ")}. Resolve and stage them first, then re-run the inventory.`,
    );
    this.paths = paths;
  }
}

const fail = (message: string): never => panic(new GitInventoryError(message));

const list = (
  cwd: string,
  flags: string[],
  { pathspecs = [], onFailure = fail, env, timeout }: PathOptions,
) => {
  const result = spawnSync(
    "git",
    [GIT_LIST_FILES, "-z", ...flags, "--", ...pathspecs],
    {
      cwd,
      env,
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 2 ** 30,
    },
  );
  if (result.error || result.status !== 0) {
    return onFailure(
      `git ls-files failed: ${result.error?.message ?? result.stderr.toString().trim()}`,
    );
  }
  if (!isUtf8(result.stdout)) {
    return onFailure("git ls-files returned paths that are not valid UTF-8");
  }
  const output = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    result.stdout,
  );
  const records = output.split("\0");
  if (records.pop() !== "") {
    return onFailure("Incomplete Git inventory");
  }
  return records;
};

const indexEntries = (root: string, options: PathOptions, flags: string[]) =>
  list(root, flags, options).map((record) => {
    const match =
      /^(100644|100755|120000|160000) ([a-f0-9]{40}(?:[a-f0-9]{24})?) ([0-3])\t(.+)$/su.exec(
        record,
      );
    const [mode, sha, stage, path] = match?.slice(1) ?? [];
    if (!mode || !sha || !stage || !path) {
      return (options.onFailure ?? fail)(`Invalid Git index entry: ${record}`);
    }
    return {
      mode,
      sha,
      stage,
      path,
      record,
    };
  });

export const unmergedEntries = (root: string, options: PathOptions = {}) =>
  indexEntries(root, options, ["--unmerged"]);

export const stagedEntries = (root: string, options: PathOptions = {}) => {
  const entries = indexEntries(root, options, ["--stage"]);
  const conflicts = new Set<string>();
  for (const entry of entries) {
    if (entry.stage !== "0") {
      conflicts.add(entry.path);
    }
  }
  if (conflicts.size > 0) {
    const error = new UnmergedPathsError([...conflicts]);
    if (options.onFailure) {
      return options.onFailure(error.message);
    }
    return panic(error);
  }
  return entries;
};

export const trackedPaths = (root: string, options: PathOptions = {}) =>
  stagedEntries(root, options).map(({ path }) => path);

type OtherOptions = PathOptions & {
  ignored?: boolean;
  directory?: boolean;
  excludeStandard?: boolean;
};

export const untrackedPaths = (root: string, options: OtherOptions = {}) =>
  list(
    root,
    [
      "--others",
      ...(options.excludeStandard === false ? [] : ["--exclude-standard"]),
      ...(options.ignored ? ["--ignored"] : []),
      ...(options.directory ? ["--directory"] : []),
    ],
    options,
  );

// Git emits other files before cached entries. Keep the two record formats
// separate since an untracked filename can itself look like an index record.
export const workingTreePaths = (
  root: string,
  options: PathOptions & { excludeStandard?: boolean } = {},
) => [...untrackedPaths(root, options), ...trackedPaths(root, options)];

export const deletedPaths = (root: string, options: PathOptions = {}) =>
  list(root, ["--deleted"], options);

export const modifiedAndUntrackedPaths = (
  root: string,
  options: PathOptions = {},
) => list(root, ["--modified", "--others", "--exclude-standard"], options);
