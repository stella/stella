import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { gitIn, listCommitBlobs, readBlobs } from "./git-objects";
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
