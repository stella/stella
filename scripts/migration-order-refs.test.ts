import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type GitRunner,
  queuedPullRequest,
  resolveMigrationOrderRefs,
} from "./migration-order-refs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const QUEUE_REF = `refs/heads/gh-readonly-queue/main/pr-42-${SHA_A}`;
const QUEUED = "apps/api/drizzle/20261130080142_behind";

/**
 * A git double answering only the calls the resolver makes. `remote` commits
 * become local once fetched; `blobs` maps `<commit>:<path>` to a blob id.
 */
const fakeGit = ({
  commits,
  remote = [],
  pullHead,
  added = [],
  blobs = {},
}: {
  commits: readonly string[];
  remote?: readonly string[];
  pullHead?: string;
  added?: readonly string[];
  blobs?: Readonly<Record<string, string>>;
}) => {
  const local = new Set(commits);
  const calls: string[] = [];
  const git: GitRunner = (arguments_, timeoutMs) => {
    const [command, ...rest] = arguments_;
    calls.push(
      [
        ...arguments_,
        ...(timeoutMs === undefined ? [] : [`${timeoutMs}ms`]),
      ].join(" "),
    );
    const object = rest.at(-1) ?? "";
    if (command === "cat-file") {
      return { ok: local.has(object.replace("^{commit}", "")), stdout: "" };
    }
    if (command === "fetch") {
      const fetched = remote.includes(object);
      if (fetched) {
        local.add(object);
      }
      return { ok: fetched, stdout: "" };
    }
    if (command === "ls-remote") {
      return pullHead === undefined
        ? { ok: true, stdout: "" }
        : { ok: true, stdout: `${pullHead}\trefs/pull/42/head\n` };
    }
    if (command === "diff") {
      return {
        ok: true,
        stdout: added
          .map((directory) => `${directory}/migration.sql\n`)
          .join(""),
      };
    }
    if (command === "rev-parse") {
      const blob = blobs[object];
      return blob === undefined
        ? { ok: false, stdout: "" }
        : { ok: true, stdout: `${blob}\n` };
    }
    return { ok: false, stdout: "" };
  };
  return { git, calls };
};

const eventDirectories: string[] = [];
const withEvent = (event: unknown) => {
  const directory = mkdtempSync(path.join(tmpdir(), "migration-order-event-"));
  eventDirectories.push(directory);
  const file = path.join(directory, "event.json");
  writeFileSync(file, JSON.stringify(event));
  return file;
};
afterAll(() => {
  for (const directory of eventDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const pullRequestEnv = (sha: string) => ({
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_EVENT_PATH: withEvent({ pull_request: { head: { sha } } }),
});
const mergeGroupEnv = () => ({
  GITHUB_EVENT_NAME: "merge_group",
  GITHUB_EVENT_PATH: withEvent({
    merge_group: { base_sha: SHA_A, head_ref: QUEUE_REF },
  }),
});

describe("resolveMigrationOrderRefs", () => {
  test("a local run keeps the given base and starts at HEAD", () => {
    expect(
      resolveMigrationOrderRefs({
        baseRef: "origin/main",
        env: {},
        git: fakeGit({ commits: [] }).git,
      }),
    ).toEqual({
      ok: true,
      baseRef: "origin/main",
      startRef: "HEAD",
      source: "local",
    });
  });

  test("a pull request run starts at the pull request head", () => {
    expect(
      resolveMigrationOrderRefs({
        baseRef: "origin/main",
        env: pullRequestEnv(SHA_B),
        git: fakeGit({ commits: [SHA_B] }).git,
      }),
    ).toEqual({
      ok: true,
      baseRef: "origin/main",
      startRef: SHA_B,
      source: "pull-request",
    });
  });

  test("a head the checkout lacks is fetched by id", () => {
    const { git, calls } = fakeGit({ commits: [], remote: [SHA_B] });
    expect(
      resolveMigrationOrderRefs({
        baseRef: "origin/main",
        env: pullRequestEnv(SHA_B),
        git,
      }),
    ).toMatchObject({ ok: true, startRef: SHA_B, source: "pull-request" });
    expect(calls).toEqual([
      `cat-file -e ${SHA_B}^{commit}`,
      `fetch --no-tags --quiet origin ${SHA_B} 60000ms`,
      `cat-file -e ${SHA_B}^{commit}`,
    ]);
  });

  test("a pull request run without its head keeps the strict floor", () => {
    expect(
      resolveMigrationOrderRefs({
        baseRef: "origin/main",
        env: pullRequestEnv(SHA_B),
        git: fakeGit({ commits: [] }).git,
      }),
    ).toMatchObject({
      ok: true,
      baseRef: "origin/main",
      startRef: "HEAD",
      source: "fallback",
    });
  });

  test("a merge group checks against its entry base from the queued head", () => {
    expect(
      resolveMigrationOrderRefs({
        baseRef: SHA_C,
        env: mergeGroupEnv(),
        git: fakeGit({
          commits: [SHA_A, SHA_B],
          pullHead: SHA_B,
          added: [QUEUED],
          blobs: {
            [`HEAD:${QUEUED}/migration.sql`]: "1".repeat(40),
            [`${SHA_B}:${QUEUED}/migration.sql`]: "1".repeat(40),
          },
        }).git,
      }),
    ).toEqual({
      ok: true,
      baseRef: SHA_A,
      startRef: SHA_B,
      source: "merge-group",
    });
  });

  test("a merge group whose pull request head differs keeps the strict floor", () => {
    for (const blobs of [
      // The head no longer carries the queued migration.
      { [`HEAD:${QUEUED}/migration.sql`]: "1".repeat(40) },
      // The head carries another version of it.
      {
        [`HEAD:${QUEUED}/migration.sql`]: "1".repeat(40),
        [`${SHA_B}:${QUEUED}/migration.sql`]: "2".repeat(40),
      },
    ]) {
      expect(
        resolveMigrationOrderRefs({
          baseRef: SHA_C,
          env: mergeGroupEnv(),
          git: fakeGit({
            commits: [SHA_A, SHA_B],
            pullHead: SHA_B,
            added: [QUEUED],
            blobs,
          }).git,
        }),
      ).toMatchObject({
        ok: true,
        baseRef: SHA_A,
        startRef: "HEAD",
        source: "fallback",
      });
    }
    // The head cannot be looked up.
    expect(
      resolveMigrationOrderRefs({
        baseRef: SHA_C,
        env: mergeGroupEnv(),
        git: fakeGit({ commits: [SHA_A] }).git,
      }),
    ).toMatchObject({
      ok: true,
      baseRef: SHA_A,
      startRef: "HEAD",
      source: "fallback",
    });
  });

  test("a merge group without its entry base is refused", () => {
    expect(
      resolveMigrationOrderRefs({
        baseRef: SHA_C,
        env: mergeGroupEnv(),
        git: fakeGit({ commits: [] }).git,
      }),
    ).toMatchObject({ ok: false });
    expect(
      resolveMigrationOrderRefs({
        baseRef: SHA_C,
        env: {
          GITHUB_EVENT_NAME: "merge_group",
          GITHUB_EVENT_PATH: withEvent({ merge_group: {} }),
        },
        git: fakeGit({ commits: [SHA_A] }).git,
      }),
    ).toMatchObject({ ok: false });
  });

  test("reads the pull request only from a merge-queue head ref", () => {
    expect(queuedPullRequest(QUEUE_REF)).toBe("42");
    expect(queuedPullRequest(`refs/heads/main`)).toBeUndefined();
    expect(
      queuedPullRequest(`refs/heads/gh-readonly-queue/main/pr-042-${SHA_A}`),
    ).toBeUndefined();
    expect(queuedPullRequest(undefined)).toBeUndefined();
  });
});

// The order check end to end, on a repository shaped like a merge queue.
describe("the migration order CLI in CI", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "migration-order-ci-"));
  const drizzle = (name: string) => `apps/api/drizzle/${name}`;
  const INITIAL = "20261130000000_initial";
  const AHEAD = "20261130093214_ahead";
  const BEHIND = "20261130080142_behind";
  const git = (...arguments_: string[]) => {
    const result = Bun.spawnSync(["git", ...arguments_], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  const addMigration = (name: string, sql: string) => {
    mkdirSync(path.join(cwd, drizzle(name)), { recursive: true });
    writeFileSync(path.join(cwd, drizzle(name), "migration.sql"), sql);
    git("add", "apps");
  };
  const squashOnto = (base: string, branch: string, message: string) => {
    git("switch", "--detach", base);
    git("merge", "--squash", branch);
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const runCheck = (baseRef: string, env: Record<string, string> = {}) => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        path.join(cwd, "scripts/check-migration-order.ts"),
        baseRef,
      ],
      {
        cwd,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      exitCode: result.exitCode,
      output: `${result.stdout.toString()}${result.stderr.toString()}`,
    };
  };
  const mergeGroup = (entryBase: string, pullRequest: string) =>
    withEvent({
      merge_group: {
        base_sha: entryBase,
        head_ref: `refs/heads/gh-readonly-queue/main/pr-${pullRequest}-${entryBase}`,
      },
    });

  beforeAll(() => {
    const repositoryRoot = path.resolve(import.meta.dir, "..");
    mkdirSync(path.join(cwd, "scripts"), { recursive: true });
    const inventory = "packages/scripts/src/git-tracked-paths.ts";
    mkdirSync(path.dirname(path.join(cwd, inventory)), { recursive: true });
    copyFileSync(
      path.join(repositoryRoot, inventory),
      path.join(cwd, inventory),
    );
    mkdirSync(path.join(cwd, "apps/api/src/lib/db"), { recursive: true });
    mkdirSync(path.join(cwd, "apps/api/src/db/online-migration-entries"), {
      recursive: true,
    });
    for (const file of [
      "check-migration-order.ts",
      "migration-stamps.ts",
      "migration-stamp-order.ts",
      "migration-order-refs.ts",
    ]) {
      copyFileSync(
        path.join(import.meta.dir, file),
        path.join(cwd, "scripts", file),
      );
    }
    copyFileSync(
      path.join(repositoryRoot, "apps/api/src/lib/db/migration-ledger.ts"),
      path.join(cwd, "apps/api/src/lib/db/migration-ledger.ts"),
    );
    writeFileSync(
      path.join(cwd, "apps/api/src/lib/db/migration-alias-inventory.json"),
      "[]\n",
    );
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    addMigration(INITIAL, "CREATE TABLE initial (id integer);\n");
    git("add", "scripts");
    git("commit", "-m", "Initial migration");
    symlinkSync(
      path.join(repositoryRoot, "node_modules"),
      path.join(cwd, "node_modules"),
      "dir",
    );
    symlinkSync(
      path.join(import.meta.dir, "migration-commute.ts"),
      path.join(cwd, "scripts/migration-commute.ts"),
    );
    // origin is this repository, so refs/pull/<n>/head resolves as on GitHub.
    git("remote", "add", "origin", cwd);
  });

  afterAll(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  test("an entry behind a queued online-step migration it sorts before is refused", () => {
    // #10563 and #10562 landed after #10356 this way: each sorted before the
    // online step queued ahead of it, and the group checked it only against
    // main, where that step was not yet.
    git("switch", "-c", "ahead", "main");
    addMigration(AHEAD, "CREATE TABLE ahead (id integer);\n");
    writeFileSync(
      path.join(cwd, "apps/api/src/db/online-migration-entries/ahead.ts"),
      `export const entry = { introducedBy: "${AHEAD}" };\n`,
    );
    git("add", "apps");
    git("commit", "-m", "Ahead migration with an online step");
    git("switch", "-c", "behind", "main");
    addMigration(BEHIND, "CREATE TABLE behind (id integer);\n");
    git("commit", "-m", "Behind migration");
    git("update-ref", "refs/pull/8/head", "behind");

    const entryAhead = squashOnto("main", "ahead", "Queue entry for #7");
    squashOnto(entryAhead, "behind", "Queue entry for #8");
    const mainTip = git("rev-parse", "main");

    const checked = runCheck(mainTip, {
      GITHUB_EVENT_NAME: "merge_group",
      GITHUB_EVENT_PATH: mergeGroup(entryAhead, "8"),
    });
    expect(checked.exitCode).not.toBe(0);
    expect(checked.output).toContain("(merge-group)");
    expect(checked.output).toContain(
      `New migration ${drizzle(BEHIND)} sorts before ${drizzle(AHEAD)}`,
    );
    expect(checked.output).toContain(`${AHEAD} introduces an online step`);
  });

  test("an entry whose migration commutes with one merged since it started passes", () => {
    // main gained a newer, commuting migration while #9 was queued.
    git("switch", "-c", "late", "main");
    const LATE = "20261130085000_late";
    addMigration(LATE, "CREATE TABLE late (id integer);\n");
    git("commit", "-m", "Late migration");
    git("switch", "-c", "early", "main");
    addMigration("20261130070000_early", "CREATE TABLE early (id integer);\n");
    git("commit", "-m", "Early migration");
    git("update-ref", "refs/pull/9/head", "early");
    const mainWithLate = squashOnto("main", "late", "Merge #6");
    const group = squashOnto(mainWithLate, "early", "Queue entry for #9");

    const queued = runCheck(mainWithLate, {
      GITHUB_EVENT_NAME: "merge_group",
      GITHUB_EVENT_PATH: mergeGroup(mainWithLate, "9"),
    });
    expect(queued.output).toContain("(merge-group)");
    expect(queued.exitCode).toBe(0);

    // The same pull request on its CI merge commit.
    git("switch", "--detach", mainWithLate);
    git("merge", "--no-ff", "-m", "Merge early into main", "early");
    const pullRequest = runCheck(mainWithLate, {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: withEvent({
        pull_request: { head: { sha: git("rev-parse", "early") } },
      }),
    });
    expect(pullRequest.output).toContain("(pull-request)");
    expect(pullRequest.exitCode).toBe(0);

    // Without the event, HEAD is the start: the strict floor refuses it.
    git("switch", "--detach", group);
    const strict = runCheck(mainWithLate);
    expect(strict.exitCode).not.toBe(0);
    expect(strict.output).toContain("must be stamped later than");
  });

  test("a pull request whose migration does not commute with a newer one is refused", () => {
    git("switch", "-c", "late-alter", "main");
    addMigration(
      "20261130086000_late_alter",
      "ALTER TABLE initial ADD COLUMN note text;\n",
    );
    git("commit", "-m", "Late alter");
    git("switch", "-c", "early-alter", "main");
    addMigration(
      "20261130071000_early_alter",
      "ALTER TABLE initial ADD COLUMN label text;\n",
    );
    git("commit", "-m", "Early alter");
    const mainWithAlter = squashOnto("main", "late-alter", "Merge #5");
    git("switch", "--detach", mainWithAlter);
    git("merge", "--no-ff", "-m", "Merge early-alter into main", "early-alter");

    const checked = runCheck(mainWithAlter, {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: withEvent({
        pull_request: { head: { sha: git("rev-parse", "early-alter") } },
      }),
    });
    expect(checked.exitCode).not.toBe(0);
    expect(checked.output).toContain("may not commute");
  });

  test("a merge group run without its entry base is refused", () => {
    const checked = runCheck(git("rev-parse", "main"), {
      GITHUB_EVENT_NAME: "merge_group",
      GITHUB_EVENT_PATH: withEvent({
        merge_group: { head_ref: "refs/heads/x" },
      }),
    });
    expect(checked.exitCode).not.toBe(0);
    expect(checked.output).toContain(
      "Cannot check migration order: the merge group event names no entry base",
    );
  });

  test("a queued head that lost the entry's migration keeps the strict floor", () => {
    git("switch", "-c", "moved", "main");
    addMigration("20261130060000_moved", "CREATE TABLE moved (id integer);\n");
    git("commit", "-m", "Moved migration");
    git("switch", "-c", "newer", "main");
    addMigration("20261130087000_newer", "CREATE TABLE newer (id integer);\n");
    git("commit", "-m", "Newer migration");
    const mainWithNewer = squashOnto("main", "newer", "Merge #4");
    squashOnto(mainWithNewer, "moved", "Queue entry for #3");
    // The pull request head no longer carries the queued migration.
    git("update-ref", "refs/pull/3/head", "main");

    const checked = runCheck(mainWithNewer, {
      GITHUB_EVENT_NAME: "merge_group",
      GITHUB_EVENT_PATH: mergeGroup(mainWithNewer, "3"),
    });
    expect(checked.output).toContain(
      "(fallback: the head of pull request #3 does not carry",
    );
    expect(checked.exitCode).not.toBe(0);
    expect(checked.output).toContain("must be stamped later than");
  });
});
