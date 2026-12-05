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
/** What a push names as the commit before a branch that had none. */
const NO_COMMIT = "0".repeat(40);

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

  /**
   * Where a pull request's branch left its base. The base branch may have
   * moved on since the branch was cut, and the run may check out the branch
   * rather than a merge, so the base the event names need not be an
   * ancestor: the change grew out of the commit the two share.
   */
  const whereBranchLeft = (eventBase: string): string => {
    const shared = git(["merge-base", eventBase, "HEAD"]);
    return shared.ok && COMMIT_SHA.test(shared.out) ? shared.out : eventBase;
  };

  const eventName = env["GITHUB_EVENT_NAME"] ?? "";
  // Where an event ran the test, the event says what the change grew out
  // of, and nothing handed down in the environment is read: any older
  // ancestor would pass for a base and compare the file with a commit from
  // before an entry was removed, or from before the file existed.
  const fields = EVENT_BASE_FIELDS.get(eventName);
  // The workflow exports the queue's base for a merge group, and only a
  // merge group reads it: any other event names its own base.
  const exported =
    eventName === "merge_group" ? env["MERGE_GROUP_BASE_SHA"] : undefined;
  const named: unknown =
    exported ||
    (fields === undefined ? undefined : fieldAt(readEvent(), fields));
  // A branch's first push has no commit before it, so it is compared as any
  // change without an event is. Only a push names that; anything else that
  // is not a commit is a base that cannot be checked.
  const eventBase =
    typeof named === "string" && !(eventName === "push" && named === NO_COMMIT)
      ? named
      : undefined;
  if (eventBase !== undefined) {
    if (!COMMIT_SHA.test(eventBase)) {
      return {
        ok: false,
        problem: `the ${eventName} event names no base commit`,
      };
    }
    const base = asBase(
      eventName === "pull_request" ? whereBranchLeft(eventBase) : eventBase,
    );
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

  // No event at all is a run by hand, which may name the base it means. A
  // name that cannot be a base fails rather than giving way to a guess.
  const handed = env["RATCHET_BASE_REF"];
  if (eventName === "" && handed) {
    return asBase(handed);
  }

  // Otherwise: where this branch left main. On main itself that is the
  // tested commit, and the change under test is then that commit, compared
  // with the one before it.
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

/**
 * The file as the base revision holds it, parsed, or `null` where the change
 * under test is the one that introduces it.
 *
 * A base without the file is only that change while main has no file either.
 * Once main has one, a change grows out of a commit that holds it: a base
 * without it (a branch the change is stacked on, cut before the file came)
 * gives way to where the change left main, when that commit holds the file.
 * Otherwise the base is a commit from before, against which nothing would
 * count as added, and the comparison fails. The tested commit being main's
 * own tip is the one case where main says nothing about what came before:
 * the base is then main's earlier state itself.
 */
export const surfaceFileAtBase = ({
  git,
  revision,
  path,
}: {
  git: GitRead;
  revision: string;
  path: string;
}): { ok: true; file: unknown } | { ok: false; problem: string } => {
  const listed = git(["ls-tree", "--name-only", revision, "--", path]);
  if (!listed.ok) {
    return { ok: false, problem: `${revision} cannot be read` };
  }
  if (listed.out !== "") {
    const shown = git(["show", `${revision}:${path}`]);
    return shown.ok
      ? { ok: true, file: parsed(shown.out) }
      : { ok: false, problem: `${path} cannot be read at ${revision}` };
  }
  const head = git(["rev-parse", "--verify", "HEAD^{commit}"]);
  const main = git(["rev-parse", "--verify", "origin/main^{commit}"]);
  if (!head.ok || !main.ok) {
    return { ok: false, problem: "origin/main is not in this checkout" };
  }
  if (main.out === head.out) {
    return { ok: true, file: null };
  }
  // Where the change left main is looked at, so a lookup that fails is a
  // base that cannot be read, not a fork without the file.
  const fork = git(["merge-base", main.out, "HEAD"]);
  if (!fork.ok) {
    return { ok: false, problem: "no merge base with origin/main" };
  }
  if (fork.out !== head.out && fork.out !== revision) {
    const atFork = git(["ls-tree", "--name-only", fork.out, "--", path]);
    if (!atFork.ok) {
      return { ok: false, problem: `${fork.out} cannot be read` };
    }
    if (atFork.out !== "") {
      const shown = git(["show", `${fork.out}:${path}`]);
      return shown.ok
        ? { ok: true, file: parsed(shown.out) }
        : { ok: false, problem: `${path} cannot be read at ${fork.out}` };
    }
  }
  const onMain = git(["ls-tree", "--name-only", main.out, "--", path]);
  if (!onMain.ok) {
    return { ok: false, problem: "origin/main cannot be read" };
  }
  return onMain.out === ""
    ? { ok: true, file: null }
    : {
        ok: false,
        problem: `origin/main has ${path} and the base ${revision} does not`,
      };
};

const parsed = (text: string): unknown => JSON.parse(text);
