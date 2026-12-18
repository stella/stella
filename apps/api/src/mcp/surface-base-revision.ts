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

/**
 * Where each event that has a base records it in its payload. A merge
 * group's `base_sha` is not one: it is the queue entry ahead of the group,
 * and the group also carries that entry's changes (see
 * `scripts/merge-target-base.sh`).
 */
const EVENT_BASE_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  // A push carries the commit the branch pointed at before it.
  ["push", ["before"]],
  ["pull_request", ["pull_request", "base", "sha"]],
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
  const whereBranchLeft = (eventBase: string, payload: unknown): string => {
    // Match scripts/merge-target-base.sh. GitHub may build its test merge on a
    // newer target than the event recorded. A branch head can itself be a
    // merge, so identify the test merge by its second parent.
    const branch = fieldAt(payload, ["pull_request", "head", "sha"]);
    if (typeof branch === "string" && COMMIT_SHA.test(branch)) {
      const row = git(["rev-list", "--parents", "-n", "1", "HEAD"]);
      const [tip, target, second, extra] = row.out.split(" ");
      if (
        row.ok &&
        tip === head.out &&
        target !== undefined &&
        COMMIT_SHA.test(target) &&
        second === branch &&
        extra === undefined &&
        git(["merge-base", "--is-ancestor", eventBase, target]).ok
      ) {
        return target;
      }
    }
    const shared = git(["merge-base", eventBase, "HEAD"]);
    return shared.ok && COMMIT_SHA.test(shared.out) ? shared.out : eventBase;
  };

  const eventName = env["GITHUB_EVENT_NAME"] ?? "";
  // Where an event ran the test, the event says what the change grew out
  // of, and nothing handed down in the environment is read: any older
  // ancestor would pass for a base and compare the file with a commit from
  // before an entry was removed, or from before the file existed.
  const fields = EVENT_BASE_FIELDS.get(eventName);
  // A merge group is compared with where it left its target branch: the
  // base the workflow resolves for it when one is handed down, and
  // otherwise where HEAD left origin/main, below. Only a merge group reads
  // the exported base: any other event names its own.
  const exported =
    eventName === "merge_group" ? env["MERGE_GROUP_BASE_SHA"] : undefined;
  const payload = fields === undefined ? undefined : readEvent();
  const named: unknown =
    exported || (fields === undefined ? undefined : fieldAt(payload, fields));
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
      eventName === "pull_request"
        ? whereBranchLeft(eventBase, payload)
        : eventBase,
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
 * main's earlier state is then the commit before the tip. Without the file
 * there, the tip is the commit that adds it; with it, the tip changes a file
 * that already stood, and is compared with it whatever older base was named.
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
  const atBase = heldAt(git, revision, path);
  if (atBase.state !== "absent") {
    return fileOf(atBase);
  }
  const head = git(["rev-parse", "--verify", "HEAD^{commit}"]);
  const main = git(["rev-parse", "--verify", "origin/main^{commit}"]);
  if (!head.ok || !main.ok) {
    return { ok: false, problem: "origin/main is not in this checkout" };
  }
  if (main.out === head.out) {
    const before = git(["rev-parse", "--verify", "HEAD^^{commit}"]);
    if (!before.ok) {
      return {
        ok: false,
        problem: "the commit before HEAD is not in this checkout",
      };
    }
    const atBefore = heldAt(git, before.out, path);
    return atBefore.state === "absent"
      ? { ok: true, file: null }
      : fileOf(atBefore);
  }
  // Where the change left main is looked at, so a lookup that fails is a
  // base that cannot be read, not a fork without the file.
  const fork = git(["merge-base", main.out, "HEAD"]);
  if (!fork.ok) {
    return { ok: false, problem: "no merge base with origin/main" };
  }
  if (fork.out !== head.out && fork.out !== revision) {
    const atFork = heldAt(git, fork.out, path);
    if (atFork.state !== "absent") {
      return fileOf(atFork);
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

/** What one commit holds at a path: the file, nothing, or what stopped the read. */
type Held =
  | { state: "held"; file: unknown }
  | { state: "absent" }
  | { state: "unreadable"; problem: string };

const heldAt = (git: GitRead, commit: string, path: string): Held => {
  const listed = git(["ls-tree", "--name-only", commit, "--", path]);
  if (!listed.ok) {
    return { state: "unreadable", problem: `${commit} cannot be read` };
  }
  if (listed.out === "") {
    return { state: "absent" };
  }
  const shown = git(["show", `${commit}:${path}`]);
  return shown.ok
    ? { state: "held", file: parsed(shown.out) }
    : { state: "unreadable", problem: `${path} cannot be read at ${commit}` };
};

const fileOf = (
  held: Exclude<Held, { state: "absent" }>,
): { ok: true; file: unknown } | { ok: false; problem: string } =>
  held.state === "held"
    ? { ok: true, file: held.file }
    : { ok: false, problem: held.problem };

const parsed = (text: string): unknown => JSON.parse(text);
