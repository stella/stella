import { existsSync, readFileSync } from "node:fs";

/**
 * Which refs the migration order check compares, from the GitHub event.
 *
 * - `baseRef`: what lands before this change. In a merge group that is the
 *   entry's own base (main plus every entry queued ahead of it), so the
 *   change's migrations are this entry's alone and the entries ahead count
 *   as base, as they will on a deployed database.
 * - `startRef`: the pull request's own head. Its merge base with `baseRef`
 *   holds the migrations the branch already had. CI checks out a merge or
 *   merge-group commit, whose merge base with the base is the base itself.
 *
 * Any lookup that fails keeps HEAD as the start: the strictest floor, so the
 * check can only refuse more, never less. A merge group whose entry base is
 * unavailable is refused: against main it would miss the entries ahead.
 */
export type MigrationOrderRefs = {
  baseRef: string;
  startRef: string;
  source: "local" | "pull-request" | "merge-group" | "fallback";
  reason?: string;
};

/** A merge group without its entry base cannot be checked at all. */
export type MigrationOrderRefsResult =
  ({ ok: true } & MigrationOrderRefs) | { ok: false; reason: string };

const COMMIT = /^[0-9a-f]{40}$/u;
const QUEUE_REF =
  /^refs\/heads\/gh-readonly-queue\/(?:[A-Za-z0-9_.-]+\/)+pr-([1-9]\d*)-[0-9a-f]{40}$/u;
const MIGRATION_SQL =
  /^(apps\/api\/drizzle\/[0-9]{14}_[^/]+)\/migration\.sql$/u;
// Remote lookups that stall must fail, so the check keeps the strict floor.
const REMOTE_TIMEOUT_MS = 60_000;

export type GitRunner = (
  arguments_: readonly string[],
  timeoutMs?: number,
) => { ok: boolean; stdout: string };

export const gitRunner =
  (cwd: string): GitRunner =>
  (arguments_, timeoutMs) => {
    const result = Bun.spawnSync(["git", ...arguments_], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
    });
    return { ok: result.exitCode === 0, stdout: result.stdout.toString() };
  };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const field = (value: unknown, ...keys: readonly string[]) => {
  let current = value;
  for (const key of keys) {
    current = isRecord(current) ? current[key] : undefined;
  }
  return typeof current === "string" ? current : undefined;
};

/** The pull request a merge-group head ref queues, if it names one. */
export const queuedPullRequest = (headRef: string | undefined) => {
  const match = headRef === undefined ? null : QUEUE_REF.exec(headRef);
  return match?.[1];
};

/** The commit, fetched by id when the checkout lacks it. */
const ensureCommit = (git: GitRunner, commit: string) =>
  git(["cat-file", "-e", `${commit}^{commit}`]).ok ||
  (git(["fetch", "--no-tags", "--quiet", "origin", commit], REMOTE_TIMEOUT_MS)
    .ok &&
    git(["cat-file", "-e", `${commit}^{commit}`]).ok);

/** The commit `refs/pull/<number>/head` names on origin. */
const pullRequestHead = (git: GitRunner, number: string) => {
  const ref = `refs/pull/${number}/head`;
  const remote = git(["ls-remote", "origin", ref], REMOTE_TIMEOUT_MS);
  const match = /^([0-9a-f]{40})\t(\S+)\n?$/u.exec(remote.stdout);
  return remote.ok && match?.[2] === ref ? match[1] : undefined;
};

/** Migration folders `from..to` adds. */
const addedMigrations = (git: GitRunner, from: string, to: string) => {
  const diff = git([
    "diff",
    "--no-renames",
    "--diff-filter=A",
    "--name-only",
    from,
    to,
    "--",
    "apps/api/drizzle",
  ]);
  return diff.ok
    ? diff.stdout
        .split("\n")
        .flatMap((file) => MIGRATION_SQL.exec(file)?.[1] ?? [])
    : undefined;
};

export const resolveMigrationOrderRefs = ({
  baseRef,
  env,
  git,
}: {
  baseRef: string;
  env: Record<string, string | undefined>;
  git: GitRunner;
}): MigrationOrderRefsResult => {
  const eventName = env["GITHUB_EVENT_NAME"];
  if (eventName !== "pull_request" && eventName !== "merge_group") {
    return { ok: true, baseRef, startRef: "HEAD", source: "local" };
  }
  const eventPath = env["GITHUB_EVENT_PATH"];
  let event: unknown;
  if (eventPath !== undefined && existsSync(eventPath)) {
    try {
      event = JSON.parse(readFileSync(eventPath, "utf-8"));
    } catch {
      event = undefined;
    }
  }

  if (eventName === "pull_request") {
    const head = field(event, "pull_request", "head", "sha");
    return head !== undefined && COMMIT.test(head) && ensureCommit(git, head)
      ? { ok: true, baseRef, startRef: head, source: "pull-request" }
      : {
          ok: true,
          baseRef,
          startRef: "HEAD",
          source: "fallback",
          reason: "the pull request head is unavailable",
        };
  }

  // A merge group always checks against its own entry base; without one the
  // run cannot tell its own migrations from those of the entries ahead.
  const entryBase = field(event, "merge_group", "base_sha");
  if (
    entryBase === undefined ||
    !COMMIT.test(entryBase) ||
    !ensureCommit(git, entryBase)
  ) {
    return {
      ok: false,
      reason: "the merge group event names no entry base this checkout has",
    };
  }
  const strict = (reason: string): MigrationOrderRefsResult => ({
    ok: true,
    baseRef: entryBase,
    startRef: "HEAD",
    source: "fallback",
    reason,
  });
  const number = queuedPullRequest(field(event, "merge_group", "head_ref"));
  if (number === undefined) {
    return strict("the merge group names no pull request");
  }
  const head = pullRequestHead(git, number);
  if (head === undefined || !ensureCommit(git, head)) {
    return strict(`the head of pull request #${number} is unavailable`);
  }
  // A head that moved after the entry was built would describe another
  // change; it must carry every migration this entry adds, byte for byte.
  const added = addedMigrations(git, entryBase, "HEAD");
  if (added === undefined) {
    return strict("the entry's migrations could not be listed");
  }
  const blob = (commit: string, directory: string) => {
    const result = git([
      "rev-parse",
      "--verify",
      "--quiet",
      `${commit}:${directory}/migration.sql`,
    ]);
    return result.ok ? result.stdout.trim() : undefined;
  };
  const differing = added.filter((directory) => {
    const queued = blob("HEAD", directory);
    return queued === undefined || blob(head, directory) !== queued;
  });
  if (differing.length > 0) {
    return strict(
      `the head of pull request #${number} does not carry ${differing.join(", ")} as queued`,
    );
  }
  return {
    ok: true,
    baseRef: entryBase,
    startRef: head,
    source: "merge-group",
  };
};
