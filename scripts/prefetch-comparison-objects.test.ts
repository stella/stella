import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

const script = fileURLToPath(
  new URL("prefetch-comparison-objects.sh", import.meta.url),
);
// Lazy fetches against this remote fail at once, as an outage would.
const UNREACHABLE = "https://127.0.0.1:9/unreachable.git";
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

// Hooks export GIT_DIR and similar selectors, and CI its event and base; none
// may reach the fixtures.
const environment = (extra: Record<string, string> = {}) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:GIT|GITHUB|RATCHET|MERGE_GROUP|CI)_/u.test(name),
    ),
  ),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  ...extra,
});

type Spawned = { exitCode: number; stdout: string; stderr: string };

const spawn = (
  cwd: string,
  command: readonly string[],
  extra: Record<string, string> = {},
): Spawned => {
  const result = Bun.spawnSync([...command], {
    cwd,
    env: environment(extra),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

const git = (cwd: string, args: readonly string[]) => {
  const result = spawn(cwd, [
    "git",
    "-c",
    "user.name=Prefetch Test",
    "-c",
    "user.email=prefetch-test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim();
};

const prefetch = (
  cwd: string,
  args: readonly string[] = [],
  extra: Record<string, string> = {},
) => spawn(cwd, ["bash", script, ...args], extra);

const renames = (cwd: string, base: string) =>
  spawn(
    cwd,
    [
      "git",
      "diff",
      "--name-status",
      "--find-renames",
      "--find-copies",
      "--diff-filter=RC",
      base,
      "--",
    ],
    { GIT_NO_LAZY_FETCH: "1" },
  );

// A source repository whose second commit moves and edits a file, so
// rename detection must read the base version's blob.
const source = () => {
  const root = mkdtempSync(path.join(tmpdir(), "prefetch-comparison-"));
  roots.push(root);
  const origin = path.join(root, "origin");
  mkdirSync(origin);
  git(origin, ["init", "--quiet", "--initial-branch=main"]);
  git(origin, ["config", "uploadpack.allowFilter", "true"]);
  git(origin, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  writeFileSync(
    path.join(origin, "ledger.txt"),
    Array.from({ length: 200 }, (_, line) => `entry ${String(line)}\n`).join(
      "",
    ),
  );
  writeFileSync(path.join(origin, "kept.txt"), "kept\n");
  mkdirSync(path.join(origin, "docs"));
  writeFileSync(path.join(origin, "docs", "unchanged.txt"), "unchanged\n");
  git(origin, ["add", "."]);
  git(origin, ["commit", "--quiet", "-m", "base"]);
  const base = git(origin, ["rev-parse", "HEAD"]);
  git(origin, ["mv", "ledger.txt", "moved.txt"]);
  writeFileSync(path.join(origin, "moved.txt"), "entry moved\n", {
    flag: "a",
  });
  writeFileSync(path.join(origin, "kept.txt"), "kept and edited\n");
  git(origin, ["commit", "--quiet", "-am", "move"]);
  return { root, origin, base };
};

const blobless = (root: string, origin: string) => {
  const clone = path.join(root, "clone");
  git(root, [
    "clone",
    "--quiet",
    "--filter=blob:none",
    "--no-local",
    `file://${origin}`,
    clone,
  ]);
  return clone;
};

describe("prefetch-comparison-objects.sh", () => {
  test("a blobless clone cannot detect renames offline until the prefetch", () => {
    const { root, origin, base } = source();
    const clone = blobless(root, origin);
    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    const before = renames(clone, base);
    expect(before.exitCode).not.toBe(0);
    expect(before.stderr).toContain("lazy fetching disabled");

    git(clone, ["remote", "set-url", "origin", `file://${origin}`]);
    const fetched = prefetch(clone);
    expect(fetched.exitCode, fetched.stderr).toBe(0);
    expect(fetched.stdout).toContain("Fetching 2 blobs from origin.");

    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    const after = renames(clone, base);
    expect(after.exitCode, after.stderr).toBe(0);
    expect(after.stdout).toMatch(/^R\d+\tledger\.txt\tmoved\.txt$/mu);
    const again = prefetch(clone);
    expect(again.exitCode, again.stderr).toBe(0);
    expect(again.stdout).toContain("is local");
  });

  // scripts/check-ci-job-classification.ts compares with the merge base of
  // origin/main, also when the pull request targets another branch.
  test("a stacked pull request's merge base with main is local too", () => {
    const { root, origin } = source();
    const main = git(origin, ["rev-parse", "HEAD"]);
    git(origin, ["checkout", "--quiet", "-b", "stack"]);
    writeFileSync(path.join(origin, "kept.txt"), "stack\n");
    git(origin, ["commit", "--quiet", "-am", "stack"]);
    const stack = git(origin, ["rev-parse", "HEAD"]);
    git(origin, ["checkout", "--quiet", "-b", "feature"]);
    writeFileSync(path.join(origin, "kept.txt"), "feature\n");
    git(origin, ["commit", "--quiet", "-am", "feature"]);
    const clone = blobless(root, origin);
    expect(git(clone, ["merge-base", "origin/main", "HEAD"])).toBe(main);

    const fetched = prefetch(clone, [], { GITHUB_BASE_REF: "stack" });
    expect(fetched.exitCode, fetched.stderr).toBe(0);

    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    for (const [commit, content] of [
      [main, "kept and edited\n"],
      [stack, "stack\n"],
    ] as const) {
      const shown = spawn(clone, ["git", "show", `${commit}:kept.txt`], {
        GIT_NO_LAZY_FETCH: "1",
      });
      expect(shown.stdout, shown.stderr).toBe(content);
    }
  });

  test("a missing event payload is reported and the rest is fetched", () => {
    const { root, origin, base } = source();
    const clone = blobless(root, origin);
    const missing = path.join(root, "absent.json");
    const fetched = prefetch(clone, [], { GITHUB_EVENT_PATH: missing });
    expect(fetched.exitCode, fetched.stderr).toBe(0);
    expect(fetched.stderr).toContain(
      `::warning::No event payload at ${missing}`,
    );
    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    const shown = spawn(clone, ["git", "show", `${base}:kept.txt`]);
    expect(shown.exitCode, shown.stderr).toBe(0);
  });

  test.each([
    ["no base key", {}],
    ["a merge group that is not an object", { merge_group: "main" }],
    ["a pull request that is not an object", { pull_request: 7 }],
    ["a base that is not a string", { merge_group: { base_sha: 7 } }],
    ["a base that is no commit", { merge_group: { base_sha: "f".repeat(40) } }],
  ])("a payload with %s leaves the other commits covered", (_name, payload) => {
    const { root, origin, base } = source();
    const clone = blobless(root, origin);
    const eventPath = path.join(root, "event.json");
    writeFileSync(eventPath, JSON.stringify(payload));
    const fetched = prefetch(clone, [], { GITHUB_EVENT_PATH: eventPath });
    expect(fetched.exitCode, fetched.stderr).toBe(0);
    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    const shown = spawn(clone, ["git", "show", `${base}:kept.txt`]);
    expect(shown.exitCode, shown.stderr).toBe(0);
  });

  test.each(["", "{", "{} garbage", "{}{}"])(
    "a payload that is not JSON (%p) fails",
    (content) => {
      const { root, origin } = source();
      const clone = blobless(root, origin);
      const eventPath = path.join(root, "event.json");
      writeFileSync(eventPath, content);
      const fetched = prefetch(clone, [], { GITHUB_EVENT_PATH: eventPath });
      expect(fetched.exitCode).toBe(1);
      expect(fetched.stderr).toContain(`${eventPath} as JSON`);
    },
  );

  // scripts/cli-runtime-pack.test.ts archives the whole base tree it resolves
  // from the event payload; two commits later, no other default covers it.
  test.each([
    ["merge_group", (sha: string) => ({ merge_group: { base_sha: sha } })],
    ["pull_request", (sha: string) => ({ pull_request: { base: { sha } } })],
  ])("a %s base archives offline after the prefetch", (event, payload) => {
    const { root, origin, base } = source();
    writeFileSync(path.join(origin, "kept.txt"), "kept and edited twice\n");
    git(origin, ["commit", "--quiet", "-am", "advance"]);
    const clone = blobless(root, origin);
    const eventPath = path.join(root, "event.json");
    writeFileSync(eventPath, JSON.stringify(payload(base)));
    const ci = {
      GITHUB_EVENT_NAME: event,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_WORKSPACE: clone,
    };
    const revision = treeBaseRevision({
      repoRoot: clone,
      env: environment(ci),
    });
    expect(revision).toBe(base);
    const archive = () =>
      spawn(clone, [
        "git",
        "archive",
        "--format=tar",
        `--output=${path.join(root, "base.tar")}`,
        revision,
        "--",
        ".",
      ]);

    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    const before = archive();
    expect(before.exitCode).not.toBe(0);
    expect(before.stderr).toContain("from promisor remote");

    git(clone, ["remote", "set-url", "origin", `file://${origin}`]);
    const fetched = prefetch(clone, [], ci);
    expect(fetched.exitCode, fetched.stderr).toBe(0);

    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    const after = archive();
    expect(after.exitCode, after.stderr).toBe(0);
    expect(
      spawn(root, ["tar", "-xOf", "base.tar", "kept.txt", "ledger.txt"]).stdout,
    ).toStartWith("kept\nentry 0\n");
  });

  test("paths limit the fetch to what a sparse checkout reads", () => {
    const { root, origin, base } = source();
    const clone = blobless(root, origin);
    const fetched = prefetch(clone, [base, "--", "kept.txt"]);
    expect(fetched.exitCode, fetched.stderr).toBe(0);
    expect(fetched.stdout).toContain("Fetching 1 blobs from origin.");
    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    expect(
      spawn(clone, ["git", "show", `${base}:kept.txt`], {
        GIT_NO_LAZY_FETCH: "1",
      }).stdout,
    ).toBe("kept\n");
  });

  test("named paths outside the sparse cone are fetched even when unchanged", () => {
    const { root, origin, base } = source();
    const clone = path.join(root, "sparse");
    git(root, [
      "clone",
      "--quiet",
      "--filter=blob:none",
      "--no-local",
      "--no-checkout",
      `file://${origin}`,
      clone,
    ]);
    git(clone, ["sparse-checkout", "set", "--no-cone", "/kept.txt"]);
    git(clone, ["checkout", "--quiet", "main"]);
    const fetched = prefetch(clone, [base, "--", "docs"]);
    expect(fetched.exitCode, fetched.stderr).toBe(0);
    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    for (const commit of [base, "HEAD"]) {
      const read = spawn(
        clone,
        ["git", "show", `${commit}:docs/unchanged.txt`],
        { GIT_NO_LAZY_FETCH: "1" },
      );
      expect(read.exitCode, read.stderr).toBe(0);
      expect(read.stdout).toBe("unchanged\n");
    }
  });

  test("before a first checkout it fetches the named commit's blobs", () => {
    const { root, origin } = source();
    const fresh = path.join(root, "fresh");
    mkdirSync(fresh);
    git(fresh, ["init", "--quiet"]);
    git(fresh, ["remote", "add", "origin", `file://${origin}`]);
    git(fresh, ["sparse-checkout", "set", "--no-cone", "/kept.txt"]);
    git(fresh, [
      "fetch",
      "--quiet",
      "--depth=1",
      "--filter=blob:none",
      "origin",
      "main",
    ]);
    const fetched = prefetch(fresh, ["FETCH_HEAD", "--", "kept.txt"]);
    expect(fetched.exitCode, fetched.stderr).toBe(0);
    git(fresh, ["remote", "set-url", "origin", UNREACHABLE]);
    const checkout = spawn(
      fresh,
      ["git", "checkout", "--quiet", "--detach", "FETCH_HEAD"],
      { GIT_NO_LAZY_FETCH: "1" },
    );
    expect(checkout.exitCode, checkout.stderr).toBe(0);
  });

  test("--history makes every version of a path local, or those since a date", () => {
    const { root, origin } = source();
    const commitAt = (text: string | null, seconds: number) => {
      if (text === null) {
        git(origin, ["rm", "--quiet", "kept.txt"]);
      } else {
        writeFileSync(path.join(origin, "kept.txt"), text);
      }
      const date = `@${String(seconds)} +0000`;
      const committed = spawn(
        origin,
        [
          "git",
          "-c",
          "user.name=Prefetch Test",
          "-c",
          "user.email=prefetch-test@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--quiet",
          "-am",
          "edit",
        ],
        { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
      );
      expect(committed.exitCode, committed.stderr).toBe(0);
    };
    const DAY = 86_400;
    const now = 4_000_000_000;
    commitAt("a retired version\n", now - 10 * DAY);
    commitAt("the version before the window\n", now - 5 * DAY);
    commitAt("the last version\n", now - 60);
    commitAt(null, now - 30);
    const log = (cwd: string, args: readonly string[]) =>
      spawn(cwd, ["git", "log", "-p", "--format=", ...args, "--", "kept.txt"], {
        GIT_NO_LAZY_FETCH: "1",
      });
    const clone = blobless(root, origin);
    const since = `--since=@${String(now - DAY)}`;
    expect(log(clone, [since]).exitCode).not.toBe(0);

    const recent = prefetch(clone, [
      `--history=@${String(now - DAY)}`,
      "--",
      "kept.txt",
    ]);
    expect(recent.exitCode, recent.stderr).toBe(0);
    expect(log(clone, [since]).stdout).toContain(
      "-the version before the window",
    );
    expect(log(clone, []).exitCode).not.toBe(0);

    const all = prefetch(clone, ["--history", "--", "kept.txt"]);
    expect(all.exitCode, all.stderr).toBe(0);
    git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
    expect(log(clone, [])).toEqual(log(origin, []));
  });

  test("--history without paths is refused", () => {
    const { root, origin } = source();
    const refused = prefetch(blobless(root, origin), ["--history"]);
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("--history requires paths");
  });

  test("a named commit that does not resolve fails", () => {
    const { root, origin } = source();
    const clone = blobless(root, origin);
    const result = prefetch(clone, ["no-such-ref"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Cannot resolve no-such-ref to a commit");
  });

  test("a clone with every object has nothing to fetch", () => {
    const { origin } = source();
    const result = prefetch(origin);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("Not a partial clone");
  });

  test("a shallow checkout may lack the base its caller fetches later", () => {
    const { root, origin, base } = source();
    const clone = path.join(root, "shallow");
    git(root, ["clone", "--quiet", "--depth=1", `file://${origin}`, clone]);
    expect(spawn(clone, ["git", "cat-file", "-e", base]).exitCode).not.toBe(0);

    const result = prefetch(clone, [base]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("Not a partial clone");
  });

  test.each(["the event payload", "the planned base"])(
    "a merge covers both ends of its request's diff from %s",
    (recorded) => {
      const { root, origin } = source();
      const lines = Array.from(
        { length: 40 },
        (_, line) => `line ${String(line)}`,
      );
      const write = (content: readonly string[]) => {
        writeFileSync(
          path.join(origin, "shared.txt"),
          `${content.join("\n")}\n`,
        );
        git(origin, ["add", "shared.txt"]);
        git(origin, ["commit", "--quiet", "-m", "shared"]);
        return git(origin, ["rev-parse", "HEAD"]);
      };
      const fork = write(lines);
      git(origin, ["checkout", "--quiet", "-b", "request"]);
      const head = write(["request", ...lines.slice(1)]);
      git(origin, ["checkout", "--quiet", "main"]);
      const target = write([...lines.slice(0, -1), "main"]);
      git(origin, ["merge", "--quiet", "--no-ff", "-m", "merge", "request"]);

      const clone = blobless(root, origin);
      const eventPath = path.join(root, "event.json");
      writeFileSync(
        eventPath,
        JSON.stringify({ pull_request: { base: { sha: target } } }),
      );
      const fetched = prefetch(
        clone,
        [],
        recorded === "the event payload"
          ? { GITHUB_EVENT_PATH: eventPath }
          : { CI_COMPARISON_BASE: target },
      );
      expect(fetched.exitCode, fetched.stderr).toBe(0);

      git(clone, ["remote", "set-url", "origin", UNREACHABLE]);
      const diff = spawn(
        clone,
        ["git", "diff", "--binary", `${fork}..${head}`],
        {
          GIT_NO_LAZY_FETCH: "1",
        },
      );
      expect(diff.exitCode, diff.stderr).toBe(0);
      expect(diff.stdout).toContain("+request");
    },
  );

  // The wrapper fails one Git read and passes every other command on.
  test.each([
    { name: "the first tree listing", match: "diff-tree", call: 1, args: [] },
    { name: "the last object scan", match: "cat-file", call: 2, args: [] },
    {
      name: "the history listing",
      match: "--full-history",
      call: 1,
      args: ["--history", "--", "kept.txt"],
    },
  ])("a failure of $name is not an empty result", ({ match, call, args }) => {
    const { root, origin } = source();
    const clone = blobless(root, origin);
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const count = path.join(root, "calls");
    writeFileSync(
      path.join(bin, "git"),
      `#!/usr/bin/env bash
if [[ " $* " == *" ${match} "* ]]; then
  echo call >> "${count}"
  if [[ "$(wc -l < "${count}" | tr -d ' ')" == ${String(call)} ]]; then exit 128; fi
fi
exec "${Bun.which("git") ?? "git"}" "$@"
`,
      { mode: 0o755 },
    );
    const result = prefetch(clone, args, {
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
    });
    expect(result.exitCode).not.toBe(0);
  });
});
