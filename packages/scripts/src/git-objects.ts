// Reads files of a commit straight from Git's object database, without
// writing that commit's tree to disk.
export type GitResult =
  { type: "ok"; output: Uint8Array } | { type: "failed"; detail: string };

export type RunGit = (args: string[], input?: string) => GitResult;

export const gitIn =
  (repository: string): RunGit =>
  (args, input) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: repository,
      stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
    });
    return result.exitCode === 0
      ? { type: "ok", output: result.stdout }
      : { type: "failed", detail: result.stderr.toString().trim() };
  };

type TreeEntry = {
  mode: string;
  type: "blob" | "tree" | "commit";
  object: string;
  file: string;
};

const TREE_ENTRY = /^(\d+) (blob|tree|commit) ([a-f0-9]+)\t(.+)$/su;

const isTreeEntryType = (type: string | undefined): type is TreeEntry["type"] =>
  type === "blob" || type === "tree" || type === "commit";

type ParseTreeResult =
  { type: "ok"; entries: TreeEntry[] } | { type: "failed"; detail: string };

/**
 * The entries of `git ls-tree -z` output. A row that does not parse fails:
 * dropped, its path would look absent.
 */
const parseTree = (output: Uint8Array): ParseTreeResult => {
  const entries: TreeEntry[] = [];
  for (const row of new TextDecoder().decode(output).split("\0")) {
    if (row === "") {
      continue;
    }
    const [, mode, type, object, file] = TREE_ENTRY.exec(row) ?? [];
    if (
      mode === undefined ||
      !isTreeEntryType(type) ||
      object === undefined ||
      file === undefined
    ) {
      return { type: "failed", detail: `Invalid git tree entry: ${row}` };
    }
    entries.push({ mode, type, object, file });
  }
  return { type: "ok", entries };
};

const REGULAR_FILE_MODE = /^100\d{3}$/u;

export type CommitBlob = {
  file: string;
  object: string;
  /** A symlink's blob holds its target path, not source text. */
  kind: "file" | "symlink";
};

type ListCommitBlobsResult =
  { type: "ok"; blobs: CommitBlob[] } | { type: "failed"; detail: string };

/** The blobs of a commit, under `paths` when given; submodules have none. */
export const listCommitBlobs = (
  ref: string,
  runGit: RunGit,
  paths: readonly string[] = [],
): ListCommitBlobsResult => {
  const listing = runGit(["ls-tree", "-r", "-z", ref, "--", ...paths]);
  if (listing.type === "failed") {
    return listing;
  }
  const tree = parseTree(listing.output);
  if (tree.type === "failed") {
    return tree;
  }
  return {
    type: "ok",
    blobs: tree.entries.flatMap(({ mode, type, object, file }) =>
      type === "blob"
        ? [
            {
              file,
              object,
              kind: REGULAR_FILE_MODE.test(mode) ? "file" : "symlink",
            },
          ]
        : [],
    ),
  };
};

/** The remote a partial clone fetches its missing objects from, if it is one. */
const promisorRemote = (runGit: RunGit): string | undefined => {
  const promisors = runGit([
    "config",
    "--type=bool",
    "--get-regexp",
    String.raw`^remote\..+\.promisor$`,
  ]);
  return promisors.type === "ok"
    ? /^remote\.(.+)\.promisor true$/mu
        .exec(new TextDecoder().decode(promisors.output))
        ?.at(1)
    : undefined;
};

// A setting for one protocol outranks `protocol.allow`, so each is named.
const REFUSE_EVERY_TRANSPORT = [
  "protocol.allow",
  "protocol.file.allow",
  "protocol.git.allow",
  "protocol.http.allow",
  "protocol.https.allow",
  "protocol.ssh.allow",
].flatMap((setting) => ["-c", `${setting}=never`]);

/**
 * Only a partial clone fetches on demand, so a complete one runs as it is. Git
 * before 2.45 rejects the option; `olderGitArgs` takes its place there.
 */
const refusingLazyFetch = (
  runGit: RunGit,
  promisor: string | undefined,
  olderGitArgs: readonly string[],
): RunGit =>
  promisor === undefined
    ? runGit
    : (args, input) => {
        const result = runGit(["--no-lazy-fetch", ...args], input);
        return result.type === "failed" &&
          result.detail.includes("--no-lazy-fetch")
          ? runGit([...olderGitArgs, ...args], input)
          : result;
      };

/**
 * Runs Git so that no command fetches an object this clone lacks. Older Git
 * still tries to, and fails because it may use no transport.
 */
export const withoutLazyFetch = (runGit: RunGit): RunGit =>
  refusingLazyFetch(runGit, promisorRemote(runGit), REFUSE_EVERY_TRANSPORT);

type FindMissingObjectsResult =
  { type: "ok"; missing: string[] } | { type: "failed"; detail: string };

/** The objects the repository does not hold, as `runGit` reports them. */
const findMissingObjects = (
  objects: readonly string[],
  runGit: RunGit,
): FindMissingObjectsResult => {
  const check = runGit(
    ["cat-file", "--batch-check=%(objectname)"],
    `${objects.join("\n")}\n`,
  );
  if (check.type === "failed") {
    return check;
  }
  return {
    type: "ok",
    missing: new TextDecoder()
      .decode(check.output)
      .split("\n")
      .flatMap((line) => {
        const [object, state] = line.split(" ");
        return state === "missing" && object !== undefined ? [object] : [];
      }),
  };
};

/**
 * CI checks out a blobless clone (`filter: blob:none`), which holds only the
 * blobs its checkout wrote; `cat-file --batch` would fetch every other one in
 * a round trip of its own, so a large diff spent minutes on base versions.
 * One fetch of every missing blob replaces those round trips.
 */
export const fetchMissingObjects = (
  objects: readonly string[],
  runGit: RunGit,
): GitResult => {
  const remote = promisorRemote(runGit);
  // This read may fetch, so on older Git the check itself fetches what is
  // missing, one object at a time.
  const check = findMissingObjects(
    objects,
    refusingLazyFetch(runGit, remote, []),
  );
  if (check.type === "failed") {
    return check;
  }
  const { missing } = check;
  if (missing.length === 0) {
    return { type: "ok", output: new Uint8Array() };
  }
  if (remote === undefined) {
    return {
      type: "failed",
      detail: `${String(missing.length)} source objects are missing and no promisor remote can supply them`,
    };
  }
  // Match Git's lazy fetch: object IDs may be blobs, so commit negotiation
  // must not interpret them as revision tips.
  return runGit(
    [
      "-c",
      "fetch.negotiationAlgorithm=noop",
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      "--filter=blob:none",
      "--stdin",
      remote,
    ],
    `${missing.join("\n")}\n`,
  );
};

type ReadBlobsResult =
  | { type: "ok"; contents: Map<string, Uint8Array> }
  | { type: "failed"; detail: string };

/** Reads the batch as `runGit` runs it: whether Git may fetch is the caller's. */
const readBlobBatch = (
  blobs: readonly Pick<CommitBlob, "file" | "object">[],
  runGit: RunGit,
): ReadBlobsResult => {
  const contents = new Map<string, Uint8Array>();
  if (blobs.length === 0) {
    return { type: "ok", contents };
  }
  const objects = runGit(
    ["cat-file", "--batch"],
    `${blobs.map(({ object }) => object).join("\n")}\n`,
  );
  if (objects.type === "failed") {
    return objects;
  }
  const decoder = new TextDecoder();
  let offset = 0;
  for (const { file, object } of blobs) {
    const headerEnd = objects.output.indexOf(10, offset);
    if (headerEnd === -1) {
      return { type: "failed", detail: "Truncated git object batch" };
    }
    const header = decoder.decode(objects.output.subarray(offset, headerEnd));
    const size = Number(header.split(" ").at(2));
    if (
      !header.startsWith(`${object} blob `) ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      return {
        type: "failed",
        detail: `Invalid git object header for ${file}`,
      };
    }
    const start = headerEnd + 1;
    const end = start + size;
    if (end >= objects.output.length || objects.output.at(end) !== 10) {
      return { type: "failed", detail: `Truncated git object for ${file}` };
    }
    contents.set(file, objects.output.subarray(start, end));
    offset = end + 1;
  }
  return { type: "ok", contents };
};

/** Every blob's bytes by file, in one batch; a blob Git cannot supply fails. */
export const readBlobs = (
  blobs: readonly Pick<CommitBlob, "file" | "object">[],
  runGit: RunGit,
): ReadBlobsResult => {
  if (blobs.length === 0) {
    return { type: "ok", contents: new Map() };
  }
  const fetched = fetchMissingObjects(
    blobs.map(({ object }) => object),
    runGit,
  );
  return fetched.type === "failed" ? fetched : readBlobBatch(blobs, runGit);
};

type ReadRevisionFilesOptions = {
  revision: string;
  /** Paths from the repository root. */
  files: readonly string[];
  runGit: RunGit;
  /**
   * What to do about a file whose content this clone lacks: fetch every such
   * file in one round trip, or fail without using the network.
   */
  missingObjects: "fetch" | "fail";
};

type ReadRevisionFilesResult =
  | {
      type: "ok";
      contents: Map<string, Uint8Array>;
      /** The requested paths the revision does not have. */
      absent: Set<string>;
    }
  | { type: "failed"; detail: string };

/**
 * Reads `<revision>:<path>` for every path. The revision's tree decides which
 * paths are absent, so a revision that does not resolve, content this clone
 * lacks and a path that is not a file all fail rather than read as absent.
 */
export const readRevisionFiles = ({
  revision,
  files,
  runGit,
  missingObjects,
}: ReadRevisionFilesOptions): ReadRevisionFilesResult => {
  const git = missingObjects === "fail" ? withoutLazyFetch(runGit) : runGit;
  const listing = git(["ls-tree", "-r", "-t", "-z", "--full-tree", revision]);
  if (listing.type === "failed") {
    return listing;
  }
  const tree = parseTree(listing.output);
  if (tree.type === "failed") {
    return tree;
  }
  const entries = new Map(tree.entries.map((entry) => [entry.file, entry]));
  const absent = new Set<string>();
  const blobs: TreeEntry[] = [];
  for (const file of new Set(files)) {
    const entry = entries.get(file);
    if (entry === undefined) {
      absent.add(file);
      continue;
    }
    if (entry.type !== "blob") {
      return {
        type: "failed",
        detail: `${file} is not a file at ${revision}`,
      };
    }
    blobs.push(entry);
  }
  if (missingObjects === "fail" && blobs.length > 0) {
    const check = findMissingObjects(
      blobs.map(({ object }) => object),
      git,
    );
    if (check.type === "failed") {
      return check;
    }
    if (check.missing.length > 0) {
      return {
        type: "failed",
        detail: `This clone lacks the content of ${String(check.missing.length)} files at ${revision}, and this read does not fetch. Run \`bash scripts/prefetch-comparison-objects.sh ${revision}\`, then try again.`,
      };
    }
  }
  const read =
    missingObjects === "fail"
      ? readBlobBatch(blobs, git)
      : readBlobs(blobs, git);
  return read.type === "failed"
    ? read
    : { type: "ok", contents: read.contents, absent };
};
