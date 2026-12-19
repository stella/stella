import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createTestState } from "@stll/test-state";

import {
  fetchMissingObjects,
  listCommitBlobs,
  offlineGitIn,
  readBlobs,
  readRevisionFiles,
} from "./git-objects";
import { repositoryGitEnv } from "./git-tracked-paths";

const testState = createTestState({ file: import.meta.path, config: {} });
const root = mkdtempSync(path.join(tmpdir(), "git-objects-"));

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

testState.beforeAll(async () => {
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
  const listing = listCommitBlobs({
    repository: root,
    revision: "HEAD",
    ...(paths === undefined ? {} : { paths }),
  });
  return listing.type === "ok" ? listing.blobs : [];
};

test("a commit's files read back byte for byte, with symlinks marked", () => {
  const blobs = listed();
  expect(
    blobs.filter(({ kind }) => kind === "symlink").map(({ file }) => file),
  ).toEqual(["link.txt"]);

  const read = readBlobs(
    blobs.filter(({ kind }) => kind === "file"),
    root,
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
    root,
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
    repository: root,
    revision: "HEAD",
    files,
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

/** Sets `variables` for the rest of the test; Git processes inherit them. */
const setEnv = (variables: Record<string, string>) => {
  for (const [name, value] of Object.entries(variables)) {
    testState.setEnv(name, value);
  }
};

const GIT = Bun.which("git") ?? "git";

/** A PATH on which `git` is `script`. */
const gitScript = (name: string, script: string) => {
  const bin = path.join(root, ".git", `bin-${name}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "git"), `#!/usr/bin/env bash\n${script}\n`, {
    mode: 0o755,
  });
  return { PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}` };
};

/** Git before 2.45 rejects the option and ignores the variable. */
const olderGit = () =>
  gitScript(
    "older",
    `unset GIT_NO_LAZY_FETCH
for argument in "$@"; do
  if [[ "$argument" == --no-lazy-fetch ]]; then
    echo "unknown option: --no-lazy-fetch" >&2
    exit 129
  fi
done
exec "${GIT}" "$@"`,
  );

test("older Git still reads present blobs and reports missing ones", () => {
  const blobs = listed().filter(({ kind }) => kind === "file");
  setEnv(olderGit());
  const read = readBlobs(blobs, root);
  expect(read.type).toBe("ok");
  expect(read.type === "ok" ? read.contents.size : 0).toBe(
    Object.keys(FILES).length,
  );

  const missing = readBlobs(
    [{ file: "absent.txt", object: "1".repeat(40) }],
    root,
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
    setEnv(olderGit());
    expect(
      readFiles([...Object.keys(FILES), "absent.txt"], { missingObjects }),
    ).toEqual({ type: "ok", contents: FILES, absent: ["absent.txt"] });
  },
);

test("no objects need no Git command", () => {
  setEnv(gitScript("none", "exit 1"));
  expect(fetchMissingObjects([], root).type).toBe("ok");
  expect(listed()).toEqual([]);
});

test.each([
  ["a line short", `"${GIT}" "$@" | sed '$d'`],
  ["a line long", `"${GIT}" "$@"; echo`],
  ["without its last line ending", `printf %s "$("${GIT}" "$@")"`],
  ["about other objects", `"${GIT}" "$@" | tr 0-9a-f 1-9a-f0`],
])("an object check answered %s fails", (name, script) => {
  const objects = listed().map(({ object }) => object);
  expect(fetchMissingObjects(objects, root).type).toBe("ok");
  setEnv(gitScript(name.replaceAll(" ", "-"), script));
  expect(fetchMissingObjects(objects, root).type).toBe("failed");
});

test.each([
  ["without a size", "sed 's/ blob .*/ blob /'"],
  ["with a size that is not decimal", "sed 's/ blob 0/ blob 0x0/'"],
  ["with a field too many", "sed 's/ blob 0/ blob 0 0/'"],
  ["of another type", "sed 's/ blob / tree /'"],
  ["with content after the last object", "{ cat; echo more; }"],
])("a batch answered %s fails", (name, filter) => {
  const blobs = listed(["empty.txt"]);
  expect(readBlobs(blobs, root).type).toBe("ok");
  setEnv(
    gitScript(
      name.replaceAll(" ", "-"),
      `if [[ "$*" == "cat-file --batch" ]]; then
  "${GIT}" "$@" | ${filter}
else
  exec "${GIT}" "$@"
fi`,
    ),
  );
  expect(readBlobs(blobs, root).type).toBe("failed");
});

/** A blobless clone, and how often its remote was asked for objects. */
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
  const log = path.join(clone, "upload-pack.log");
  const uploadPack = path.join(clone, "upload-pack.sh");
  writeFileSync(log, "");
  writeFileSync(
    uploadPack,
    `#!/bin/sh\necho fetch >> "${log}"\nexec "${GIT}" upload-pack "$@"\n`,
    { mode: 0o755 },
  );
  const configure = (...setting: string[]) => {
    git("-C", clone, "config", ...setting);
  };
  configure("remote.origin.uploadpack", uploadPack);
  return {
    clone,
    configure,
    fetches: () => readFileSync(log, "utf-8").split("\n").length - 1,
  };
};

test("a blobless clone fails without fetching, or fetches, but never reports absent", () => {
  const { clone: repository, fetches } = bloblessClone("blobless-clone");
  const files = ["a.txt", "nested/no-newline.txt", "absent.txt"];
  expect(readFiles(files, { repository })).toEqual({
    type: "failed" as const,
    detail:
      "This clone lacks the content of 2 files at HEAD, and this read does not fetch. Run `bash scripts/prefetch-comparison-objects.sh HEAD`, then try again.",
  });
  // A path the revision lacks is absent without any content.
  expect(readFiles(["absent.txt"], { repository })).toEqual({
    type: "ok",
    contents: {},
    absent: ["absent.txt"],
  });
  expect(fetches()).toBe(0);

  const complete = {
    type: "ok" as const,
    contents: {
      "a.txt": FILES["a.txt"],
      "nested/no-newline.txt": FILES["nested/no-newline.txt"],
    },
    absent: ["absent.txt"],
  };
  expect(readFiles(files, { repository, missingObjects: "fetch" })).toEqual(
    complete,
  );
  expect(fetches()).toBe(1);
  expect(readFiles(files, { repository })).toEqual(complete);
  expect(fetches()).toBe(1);
});

test("a blobless clone on older Git fetches when the read may", () => {
  const { clone: repository, fetches } = bloblessClone("older-git-clone");
  const files = ["a.txt", "absent.txt"];
  const complete = {
    type: "ok" as const,
    contents: { "a.txt": FILES["a.txt"] },
    absent: ["absent.txt"],
  };
  setEnv(olderGit());
  expect(readFiles(files, { repository, missingObjects: "fetch" })).toEqual(
    complete,
  );
  expect(fetches()).toBe(1);
  expect(readFiles(files, { repository })).toEqual(complete);
});

type Clone = ReturnType<typeof bloblessClone>;

test.each<[string, (clone: Clone) => Record<string, string>]>([
  ["nothing else set", () => ({})],
  ["an inherited protocol list", () => ({ GIT_ALLOW_PROTOCOL: "file:https" })],
  [
    "a protocol the user's configuration allows",
    ({ clone }) => {
      const config = path.join(clone, "user.gitconfig");
      writeFileSync(config, '[protocol "file"]\n\tallow = always\n');
      return { GIT_CONFIG_GLOBAL: config };
    },
  ],
  [
    "an invalid promisor setting on another remote",
    ({ configure }) => {
      configure("remote.other.promisor", "invalid");
      return {};
    },
  ],
  [
    "a promisor named only by the repository extension",
    ({ configure }) => {
      configure("extensions.partialClone", "origin");
      configure("--unset", "remote.origin.promisor");
      return {};
    },
  ],
  ["trace output", () => ({ GIT_TRACE2: "1" })],
])(
  "a read that may not fetch reaches no remote on older Git: %s",
  (name, setUp) => {
    const clone = bloblessClone(`refused-${name.replaceAll(/\W+/gu, "-")}`);
    const { clone: repository, fetches } = clone;
    setEnv({ ...setUp(clone), ...olderGit() });
    expect(readFiles(["a.txt"], { repository }).type).toBe("failed");
    expect(
      offlineGitIn(repository)(["cat-file", "-e", "HEAD:a.txt"]).type,
    ).toBe("failed");
    expect(fetches()).toBe(0);
  },
);
