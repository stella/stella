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
  const blobs: CommitBlob[] = [];
  for (const row of new TextDecoder().decode(listing.output).split("\0")) {
    const match = /^(\d+) blob ([a-f0-9]+)\t(.+)$/su.exec(row);
    const mode = match?.at(1);
    const object = match?.at(2);
    const file = match?.at(3);
    if (mode === undefined || object === undefined || file === undefined) {
      continue;
    }
    blobs.push({
      file,
      object,
      kind: REGULAR_FILE_MODE.test(mode) ? "file" : "symlink",
    });
  }
  return { type: "ok", blobs };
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
  const input = `${objects.join("\n")}\n`;
  const batchCheckArgs = ["cat-file", "--batch-check=%(objectname)"];
  const noLazyCheck = runGit(["--no-lazy-fetch", ...batchCheckArgs], input);
  // Git < 2.45 (for example Ubuntu 24.04's Git 2.43) rejects --no-lazy-fetch.
  const check =
    noLazyCheck.type === "failed" &&
    noLazyCheck.detail.includes("--no-lazy-fetch")
      ? runGit(batchCheckArgs, input)
      : noLazyCheck;
  if (check.type === "failed") {
    return check;
  }
  const missing = new TextDecoder()
    .decode(check.output)
    .split("\n")
    .flatMap((line) => {
      const [object, state] = line.split(" ");
      return state === "missing" && object !== undefined ? [object] : [];
    });
  if (missing.length === 0) {
    return check;
  }
  const promisors = runGit([
    "config",
    "--get-regexp",
    String.raw`^remote\..+\.promisor$`,
  ]);
  const remote =
    promisors.type === "ok"
      ? /^remote\.(.+)\.promisor true$/mu
          .exec(new TextDecoder().decode(promisors.output))
          ?.at(1)
      : undefined;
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

/** Every blob's bytes by file, in one batch; a blob Git cannot supply fails. */
export const readBlobs = (
  blobs: readonly Pick<CommitBlob, "file" | "object">[],
  runGit: RunGit,
): ReadBlobsResult => {
  const contents = new Map<string, Uint8Array>();
  if (blobs.length === 0) {
    return { type: "ok", contents };
  }
  const wanted = blobs.map(({ object }) => object);
  const fetched = fetchMissingObjects(wanted, runGit);
  if (fetched.type === "failed") {
    return fetched;
  }
  const objects = runGit(["cat-file", "--batch"], `${wanted.join("\n")}\n`);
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
