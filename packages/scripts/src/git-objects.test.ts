import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  gitIn,
  listCommitBlobs,
  readBlobs,
  readRevisionFiles,
  type RunGit,
} from "./git-objects";
import { repositoryGitEnv } from "./git-tracked-paths";

const root = mkdtempSync(path.join(tmpdir(), "git-objects-"));
const runGit = gitIn(root);

const FILES = {
  "a.txt": "first\n",
  "empty.txt": "",
  "nested/no-newline.txt": "last line without a newline",
  "nested/unicode ž.txt": "příliš\n\n",
};

const git = (...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: repositoryGitEnv(),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
};

beforeAll(async () => {
  git("init", "-b", "main");
  for (const [file, contents] of Object.entries(FILES)) {
    await Bun.write(path.join(root, file), contents);
  }
  symlinkSync("a.txt", path.join(root, "link.txt"));
  git("add", "--all");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-m",
    "fixture",
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const listed = (paths?: readonly string[]) => {
  const listing = listCommitBlobs("HEAD", runGit, paths);
  return listing.type === "ok" ? listing.blobs : [];
};

test("a commit's files read back byte for byte, with symlinks marked", () => {
  const blobs = listed();
  expect(
    blobs.filter(({ kind }) => kind === "symlink").map(({ file }) => file),
  ).toEqual(["link.txt"]);

  const read = readBlobs(
    blobs.filter(({ kind }) => kind === "file"),
    runGit,
  );
  expect(read.type).toBe("ok");
  const contents = read.type === "ok" ? read.contents : new Map();
  expect(
    Object.fromEntries(
      [...contents].map(([file, bytes]) => [
        file,
        new TextDecoder().decode(bytes),
      ]),
    ),
  ).toEqual(FILES);
});

test("a listing can be limited to paths", () => {
  expect(listed(["nested"]).map(({ file }) => file)).toEqual([
    "nested/no-newline.txt",
    "nested/unicode ž.txt",
  ]);
});

test("an object the repository lacks fails the whole read", () => {
  const [present] = listed(["a.txt"]);
  const read = readBlobs(
    [
      ...(present === undefined ? [] : [present]),
      { file: "absent.txt", object: "1".repeat(40) },
    ],
    runGit,
  );
  expect(read).toEqual({
    type: "failed",
    detail:
      "1 source objects are missing and no promisor remote can supply them",
  });
});

const readFiles = (
  files: readonly string[],
  options: Partial<Parameters<typeof readRevisionFiles>[0]> = {},
) => {
  const read = readRevisionFiles({
    revision: "HEAD",
    files,
    runGit,
    missingObjects: "fail",
    ...options,
  });
  const decoder = new TextDecoder();
  return read.type === "failed"
    ? read
    : {
        type: read.type,
        contents: Object.fromEntries(
          [...read.contents].map(([file, bytes]) => [
            file,
            decoder.decode(bytes),
          ]),
        ),
        absent: [...read.absent],
      };
};

test("a revision's files are read apart from the paths it does not have", () => {
  expect(
    readFiles([...Object.keys(FILES), "absent.txt", "nested/absent.txt"]),
  ).toEqual({
    type: "ok",
    contents: FILES,
    absent: ["absent.txt", "nested/absent.txt"],
  });
  expect(readFiles(["absent.txt"])).toEqual({
    type: "ok",
    contents: {},
    absent: ["absent.txt"],
  });
});

test("a path that is not a file and a revision that does not resolve fail", () => {
  expect(readFiles(["a.txt", "nested"])).toEqual({
    type: "failed",
    detail: "nested is not a file at HEAD",
  });
  expect(readFiles(["a.txt"], { revision: "no-such-revision" }).type).toBe(
    "failed",
  );
});

test("a read that may not fetch starts no Git command that could", () => {
  const commands: string[][] = [];
  const partial: RunGit = (args, input) => {
    commands.push(args);
    return runGit(["-c", "remote.origin.promisor=true", ...args], input);
  };
  expect(readFiles(["a.txt", "absent.txt"], { runGit: partial }).type).toBe(
    "ok",
  );
  // The clone's kind, one listing, one check for missing objects, one read.
  expect(commands.map((args) => args.slice(0, 2))).toEqual([
    ["config", "--type=bool"],
    ["--no-lazy-fetch", "ls-tree"],
    ["--no-lazy-fetch", "cat-file"],
    ["--no-lazy-fetch", "cat-file"],
  ]);
});

test("older Git without --no-lazy-fetch still reads present blobs and reports missing ones", () => {
  const olderRunGit: typeof runGit = (args, input) =>
    args.includes("--no-lazy-fetch")
      ? { type: "failed", detail: "unknown option: --no-lazy-fetch" }
      : runGit(args, input);
  const blobs = listed().filter(({ kind }) => kind === "file");

  const read = readBlobs(blobs, olderRunGit);
  expect(read.type).toBe("ok");
  expect(read.type === "ok" ? read.contents.size : 0).toBe(
    Object.keys(FILES).length,
  );

  const missing = readBlobs(
    [{ file: "absent.txt", object: "1".repeat(40) }],
    olderRunGit,
  );
  expect(missing).toEqual({
    type: "failed",
    detail:
      "1 source objects are missing and no promisor remote can supply them",
  });
});

test.each(["fetch", "fail"] as const)(
  "a complete clone's revision files read through an older Git (missing objects: %s)",
  (missingObjects) => {
    const olderGit: RunGit = (args, input) =>
      args.includes("--no-lazy-fetch")
        ? { type: "failed", detail: "unknown option: --no-lazy-fetch" }
        : runGit(args, input);
    expect(
      readFiles([...Object.keys(FILES), "absent.txt"], {
        runGit: olderGit,
        missingObjects,
      }),
    ).toEqual({ type: "ok", contents: FILES, absent: ["absent.txt"] });
  },
);

const bloblessClone = (name: string) => {
  const clone = path.join(root, name);
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  git(
    "clone",
    "--quiet",
    "--no-checkout",
    "--filter=blob:none",
    `file://${root}`,
    clone,
  );
  return clone;
};

test("a blobless clone fails without fetching, or fetches, but never reports absent", () => {
  const clone = bloblessClone("blobless-clone");
  const cloneGit = gitIn(clone);
  const files = ["a.txt", "nested/no-newline.txt", "absent.txt"];
  const offline = {
    type: "failed" as const,
    detail:
      "This clone lacks the content of 2 files at HEAD, and this read does not fetch. Run `bash scripts/prefetch-comparison-objects.sh HEAD`, then try again.",
  };
  expect(readFiles(files, { runGit: cloneGit })).toEqual(offline);
  // The refused read left the clone as it was.
  expect(readFiles(files, { runGit: cloneGit })).toEqual(offline);
  // A path the revision lacks is absent without any content.
  expect(readFiles(["absent.txt"], { runGit: cloneGit })).toEqual({
    type: "ok",
    contents: {},
    absent: ["absent.txt"],
  });

  const complete = {
    type: "ok" as const,
    contents: {
      "a.txt": FILES["a.txt"],
      "nested/no-newline.txt": FILES["nested/no-newline.txt"],
    },
    absent: ["absent.txt"],
  };
  expect(
    readFiles(files, { runGit: cloneGit, missingObjects: "fetch" }),
  ).toEqual(complete);
  expect(readFiles(files, { runGit: cloneGit })).toEqual(complete);
});

test("a blobless clone on older Git still fails without fetching, or fetches", () => {
  const clone = bloblessClone("older-git-clone");
  const cloneGit = gitIn(clone);
  // A user may allow a protocol explicitly; the read still refuses it.
  expect(cloneGit(["config", "protocol.file.allow", "always"]).type).toBe("ok");
  const olderGit: RunGit = (args, input) =>
    args.includes("--no-lazy-fetch")
      ? { type: "failed", detail: "unknown option: --no-lazy-fetch" }
      : cloneGit(args, input);
  const files = ["a.txt", "absent.txt"];
  const complete = {
    type: "ok" as const,
    contents: { "a.txt": FILES["a.txt"] },
    absent: ["absent.txt"],
  };

  expect(readFiles(files, { runGit: olderGit }).type).toBe("failed");
  // The current Git confirms that the refused read fetched nothing.
  expect(readFiles(files, { runGit: cloneGit }).type).toBe("failed");
  expect(
    readFiles(files, { runGit: olderGit, missingObjects: "fetch" }),
  ).toEqual(complete);
  expect(readFiles(files, { runGit: olderGit })).toEqual(complete);
});
