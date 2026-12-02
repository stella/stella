/**
 * The revision a change to the surface file is compared with.
 *
 * The comparison only means something against a commit the change grew out
 * of: an ancestor of the tested commit that is not the tested commit itself.
 * Compared with itself, nothing was ever added; compared with an unrelated
 * commit, anything might have been. So the base an event names is checked,
 * and a base that cannot be checked fails the comparison instead of passing
 * it.
 */

/** One `git` call in the checkout: whether it succeeded, and what it printed. */
export type GitRead = (args: readonly string[]) => { ok: boolean; out: string };

type BaseRevision =
  { ok: true; revision: string } | { ok: false; problem: string };

const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const NO_COMMIT = /^0+$/u;

/** Where each event that has a base records it in its payload. */
const EVENT_BASE_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  // A push carries the commit the branch pointed at before it.
  ["push", ["before"]],
  ["pull_request", ["pull_request", "base", "sha"]],
  ["merge_group", ["merge_group", "base_sha"]],
]);

const fieldAt = (payload: unknown, fields: readonly string[]): unknown => {
  let value = payload;
  for (const field of fields) {
    value =
      typeof value === "object" && value !== null
        ? Reflect.get(value, field)
        : undefined;
  }
  return value;
};

export const surfaceBaseRevision = ({
  env,
  git,
  readEvent,
}: {
  env: Readonly<Record<string, string | undefined>>;
  git: GitRead;
  /** The event payload, read only when the event names a base. */
  readEvent: () => unknown;
}): BaseRevision => {
  const head = git(["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head.ok) {
    return { ok: false, problem: "HEAD does not resolve to a commit" };
  }
  /**
   * Whether a name is a base: a commit this checkout has, that HEAD descends
   * from, and that is not HEAD.
   */
  const asBase = (name: string): BaseRevision => {
    const commit = git([
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${name}^{commit}`,
    ]);
    return commit.ok &&
      commit.out !== head.out &&
      git(["merge-base", "--is-ancestor", commit.out, "HEAD"]).ok
      ? { ok: true, revision: commit.out }
      : { ok: false, problem: `${name} is not a commit before HEAD` };
  };

  // A base handed down by a caller is used only when it can be one. An
  // inherited value that names this commit, or history this checkout lacks,
  // is not a base, and the event decides instead.
  const handed = env["RATCHET_BASE_REF"];
  const handedBase = handed ? asBase(handed) : undefined;
  if (handedBase?.ok === true) {
    return handedBase;
  }

  const eventName = env["GITHUB_EVENT_NAME"] ?? "";
  const fields = EVENT_BASE_FIELDS.get(eventName);
  // The workflow exports the queue's base for a merge group; elsewhere the
  // variable is empty.
  const named: unknown =
    env["MERGE_GROUP_BASE_SHA"] ||
    (fields === undefined ? undefined : fieldAt(readEvent(), fields));
  // A branch's first push has no commit before it, so it is compared as any
  // change without an event is.
  const eventBase =
    typeof named === "string" && !NO_COMMIT.test(named) ? named : undefined;
  if (eventBase !== undefined) {
    if (!COMMIT_SHA.test(eventBase)) {
      return {
        ok: false,
        problem: `the ${eventName} event names no base commit`,
      };
    }
    const base = asBase(eventBase);
    return base.ok
      ? base
      : {
          ok: false,
          problem: `the base ${eventBase} of the ${eventName} event is not a commit before HEAD in this checkout`,
        };
  }
  if (fields !== undefined && typeof named !== "string") {
    return {
      ok: false,
      problem: `the ${eventName} event names no base commit`,
    };
  }

  // No event: where this branch left main. On main itself that is the tested
  // commit, and the change under test is then that commit, compared with the
  // one before it.
  const fork = git(["merge-base", "origin/main", "HEAD"]);
  if (!fork.ok) {
    return { ok: false, problem: "no merge base with origin/main" };
  }
  const left = asBase(fork.out);
  const base = left.ok ? left : asBase("HEAD^");
  return base.ok
    ? base
    : { ok: false, problem: "HEAD has no commit before it in this checkout" };
};
