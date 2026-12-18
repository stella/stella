import { describe, expect, test } from "bun:test";

import {
  type GitRead,
  surfaceBaseRevision,
  surfaceFileAtBase,
} from "@/api/mcp/surface-base-revision";

const sha = (letter: string) => letter.repeat(40);

const MAIN_BEFORE = sha("a");
const MAIN_TIP = sha("b");
const BRANCH_TIP = sha("c");
const ELSEWHERE = sha("e");
const ABSENT = sha("f");

/**
 * A checkout as `git` answers for it: each commit with its first-parent
 * history, the commit `HEAD` is on, and where `origin/main` points. A commit
 * outside `history` is one a shallow checkout did not fetch.
 */
const checkout = ({
  head,
  main = MAIN_TIP,
  history,
  secondParent,
}: {
  head: string;
  secondParent?: string;
  main?: string;
  history: Readonly<Record<string, readonly string[]>>;
}): GitRead => {
  const ancestorsOf = (commit: string) => [commit, ...(history[commit] ?? [])];
  const resolve = (name: string): string | undefined => {
    const bare = name.replace(/\^\{commit\}$/u, "");
    if (bare === "HEAD") {
      return head;
    }
    if (bare === "HEAD^") {
      return history[head]?.[0];
    }
    if (bare === "origin/main") {
      return main;
    }
    return Object.hasOwn(history, bare) ? bare : undefined;
  };
  return (args) => {
    const [command, ...rest] = args;
    if (command === "rev-list") {
      const parents = [head, history[head]?.[0], secondParent];
      return { ok: true, out: parents.filter(Boolean).join(" ") };
    }
    if (command === "rev-parse") {
      const commit = resolve(rest.at(-1) ?? "");
      return { ok: commit !== undefined, out: commit ?? "" };
    }
    if (command === "merge-base" && rest[0] === "--is-ancestor") {
      const [, ancestor = "", descendant = ""] = rest;
      const tip = resolve(descendant);
      return {
        ok: tip !== undefined && ancestorsOf(tip).includes(ancestor),
        out: "",
      };
    }
    if (command === "merge-base") {
      const [left = "", right = ""] = rest;
      const leftTip = resolve(left);
      const rightTip = resolve(right);
      const shared =
        leftTip === undefined || rightTip === undefined
          ? undefined
          : ancestorsOf(rightTip).find((commit) =>
              ancestorsOf(leftTip).includes(commit),
            );
      return { ok: shared !== undefined, out: shared ?? "" };
    }
    return { ok: false, out: "" };
  };
};

/** A branch one commit ahead of main, with main's history fetched. */
const HISTORY = {
  [BRANCH_TIP]: [MAIN_TIP, MAIN_BEFORE],
  [MAIN_TIP]: [MAIN_BEFORE],
  [MAIN_BEFORE]: [],
  [ELSEWHERE]: [],
};

const noEvent = () => undefined;

describe("the revision the surface file is compared with", () => {
  test("a push to main is compared with the commit main pointed at before", () => {
    // `origin/main` already points at the pushed commit, so the merge base
    // would be the tested commit itself.
    expect(
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "push" },
        git: checkout({ head: MAIN_TIP, history: HISTORY }),
        readEvent: () => ({ before: MAIN_BEFORE, after: MAIN_TIP }),
      }),
    ).toEqual({ ok: true, revision: MAIN_BEFORE });
  });

  test("a pull request is compared with its base", () => {
    expect(
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "pull_request" },
        git: checkout({ head: BRANCH_TIP, history: HISTORY }),
        readEvent: () => ({ pull_request: { base: { sha: MAIN_BEFORE } } }),
      }),
    ).toEqual({ ok: true, revision: MAIN_BEFORE });
  });

  test("a test merge excludes target changes since the pull request event", () => {
    const merge = sha("d");
    const git = checkout({
      head: merge,
      history: {
        ...HISTORY,
        [BRANCH_TIP]: [MAIN_BEFORE],
        [merge]: [MAIN_TIP, MAIN_BEFORE],
      },
      secondParent: BRANCH_TIP,
    });
    const compare = (head: string, base: string) =>
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "pull_request" },
        git,
        readEvent: () => ({
          pull_request: { base: { sha: base }, head: { sha: head } },
        }),
      });

    expect(compare(BRANCH_TIP, MAIN_BEFORE)).toEqual({
      ok: true,
      revision: MAIN_TIP,
    });
    // Checking out a branch which is itself a merge must keep its own changes.
    expect(compare(merge, MAIN_BEFORE)).toEqual({
      ok: true,
      revision: MAIN_BEFORE,
    });
    expect(compare(BRANCH_TIP, ELSEWHERE).ok).toBe(false);
    expect(compare(BRANCH_TIP, ABSENT).ok).toBe(false);
  });

  test("a pull request whose base moved on is compared with where its branch left it", () => {
    const MAIN_NEXT = sha("d");
    expect(
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "pull_request" },
        git: checkout({
          head: BRANCH_TIP,
          main: MAIN_NEXT,
          history: { ...HISTORY, [MAIN_NEXT]: [MAIN_TIP, MAIN_BEFORE] },
        }),
        readEvent: () => ({ pull_request: { base: { sha: MAIN_NEXT } } }),
      }),
    ).toEqual({ ok: true, revision: MAIN_TIP });
  });

  test("only a merge group reads the queue's base the workflow exports", () => {
    expect(
      surfaceBaseRevision({
        env: {
          GITHUB_EVENT_NAME: "pull_request",
          MERGE_GROUP_BASE_SHA: MAIN_BEFORE,
        },
        git: checkout({ head: BRANCH_TIP, history: HISTORY }),
        readEvent: () => ({ pull_request: { base: { sha: MAIN_TIP } } }),
      }),
    ).toEqual({ ok: true, revision: MAIN_TIP });
  });

  test("a merge group is compared with its target branch, never the queue entry ahead of it", () => {
    // Main at MAIN_BEFORE, an earlier queue entry at MAIN_TIP and this group
    // on top: the payload's `base_sha` is that entry, whose changes the group
    // also carries.
    const git = checkout({
      head: BRANCH_TIP,
      main: MAIN_BEFORE,
      history: HISTORY,
    });
    const queue = () => ({ merge_group: { base_sha: MAIN_TIP } });
    expect(
      surfaceBaseRevision({
        env: {
          GITHUB_EVENT_NAME: "merge_group",
          MERGE_GROUP_BASE_SHA: MAIN_BEFORE,
        },
        git,
        readEvent: queue,
      }),
    ).toEqual({ ok: true, revision: MAIN_BEFORE });
    for (const env of [
      { GITHUB_EVENT_NAME: "merge_group", MERGE_GROUP_BASE_SHA: "" },
      { GITHUB_EVENT_NAME: "merge_group" },
    ]) {
      expect(surfaceBaseRevision({ env, git, readEvent: queue })).toEqual({
        ok: true,
        revision: MAIN_BEFORE,
      });
    }
  });

  test("a base the shallow checkout did not fetch fails", () => {
    const shallow = checkout({
      head: BRANCH_TIP,
      history: { [BRANCH_TIP]: [] },
    });
    for (const [GITHUB_EVENT_NAME, payload] of [
      ["push", { before: ABSENT }],
      ["pull_request", { pull_request: { base: { sha: ABSENT } } }],
    ] as const) {
      expect(
        surfaceBaseRevision({
          env: { GITHUB_EVENT_NAME },
          git: shallow,
          readEvent: () => payload,
        }),
      ).toEqual({
        ok: false,
        problem: `the base ${ABSENT} of the ${GITHUB_EVENT_NAME} event is not a commit before HEAD in this checkout`,
      });
    }
    expect(
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "merge_group", MERGE_GROUP_BASE_SHA: ABSENT },
        git: shallow,
        readEvent: noEvent,
      }),
    ).toEqual({
      ok: false,
      problem: `the base ${ABSENT} of the merge_group event is not a commit before HEAD in this checkout`,
    });
  });

  test("an event base that is the tested commit, or off its history, fails", () => {
    const git = checkout({ head: BRANCH_TIP, history: HISTORY });
    for (const before of [BRANCH_TIP, ELSEWHERE]) {
      expect(
        surfaceBaseRevision({
          env: { GITHUB_EVENT_NAME: "push" },
          git,
          readEvent: () => ({ before }),
        }).ok,
      ).toBe(false);
    }
  });

  test("an event whose payload names no base fails", () => {
    const git = checkout({ head: BRANCH_TIP, history: HISTORY });
    for (const payload of [{}, { pull_request: { base: { sha: "main" } } }]) {
      expect(
        surfaceBaseRevision({
          env: { GITHUB_EVENT_NAME: "pull_request" },
          git,
          readEvent: () => payload,
        }),
      ).toEqual({
        ok: false,
        problem: "the pull_request event names no base commit",
      });
    }
  });

  test("a branch's first push is compared with where it left main", () => {
    expect(
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "push" },
        git: checkout({ head: BRANCH_TIP, history: HISTORY }),
        readEvent: () => ({ before: "0".repeat(40) }),
      }),
    ).toEqual({ ok: true, revision: MAIN_TIP });
  });

  test("only a push names no commit before it; a zero base anywhere else fails", () => {
    const git = checkout({ head: BRANCH_TIP, history: HISTORY });
    expect(
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "push" },
        git,
        readEvent: () => ({ before: "0" }),
      }),
    ).toEqual({ ok: false, problem: "the push event names no base commit" });
    for (const exported of ["0", "0".repeat(40)]) {
      expect(
        surfaceBaseRevision({
          env: {
            GITHUB_EVENT_NAME: "merge_group",
            MERGE_GROUP_BASE_SHA: exported,
          },
          git,
          readEvent: () => ({ merge_group: { base_sha: MAIN_TIP } }),
        }).ok,
      ).toBe(false);
    }
    expect(
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "pull_request" },
        git,
        readEvent: () => ({ pull_request: { base: { sha: "0".repeat(40) } } }),
      }).ok,
    ).toBe(false);
  });

  test("an event's base stands whatever base is handed down beside it", () => {
    const git = checkout({ head: BRANCH_TIP, history: HISTORY });
    // An older ancestor is a commit before HEAD too, and may predate the
    // file or an entry since removed: the event's base is the one compared.
    for (const RATCHET_BASE_REF of [
      MAIN_BEFORE,
      BRANCH_TIP,
      ELSEWHERE,
      ABSENT,
    ]) {
      expect(
        surfaceBaseRevision({
          env: { GITHUB_EVENT_NAME: "pull_request", RATCHET_BASE_REF },
          git,
          readEvent: () => ({ pull_request: { base: { sha: MAIN_TIP } } }),
        }),
      ).toEqual({ ok: true, revision: MAIN_TIP });
      expect(
        surfaceBaseRevision({
          env: { GITHUB_EVENT_NAME: "push", RATCHET_BASE_REF },
          git,
          readEvent: () => ({ before: MAIN_TIP }),
        }),
      ).toEqual({ ok: true, revision: MAIN_TIP });
      expect(
        surfaceBaseRevision({
          env: {
            GITHUB_EVENT_NAME: "merge_group",
            MERGE_GROUP_BASE_SHA: MAIN_TIP,
            RATCHET_BASE_REF,
          },
          git,
          readEvent: noEvent,
        }),
      ).toEqual({ ok: true, revision: MAIN_TIP });
      // An event that names no base of its own does not read it either.
      expect(
        surfaceBaseRevision({
          env: { GITHUB_EVENT_NAME: "workflow_dispatch", RATCHET_BASE_REF },
          git,
          readEvent: noEvent,
        }),
      ).toEqual({ ok: true, revision: MAIN_TIP });
    }
  });

  test("a run with no event may name its base, which has to be one", () => {
    const git = checkout({ head: BRANCH_TIP, history: HISTORY });
    expect(
      surfaceBaseRevision({
        env: { RATCHET_BASE_REF: MAIN_BEFORE },
        git,
        readEvent: noEvent,
      }),
    ).toEqual({ ok: true, revision: MAIN_BEFORE });
    for (const RATCHET_BASE_REF of [BRANCH_TIP, ELSEWHERE, ABSENT]) {
      expect(
        surfaceBaseRevision({
          env: { RATCHET_BASE_REF },
          git,
          readEvent: noEvent,
        }),
      ).toEqual({
        ok: false,
        problem: `${RATCHET_BASE_REF} is not a commit before HEAD`,
      });
    }
  });

  describe("the file at the base", () => {
    const PATH = "surface.json";
    /** Which commits hold the file, with `HEAD` and `origin/main` named. */
    const holding = ({
      head = BRANCH_TIP,
      main = MAIN_TIP,
      fork = MAIN_BEFORE,
      before,
      files,
    }: {
      head?: string;
      /** The commit before HEAD; absent where the checkout lacks it. */
      before?: string;
      /** `null` where the checkout has no `origin/main`. */
      main?: string | null;
      /** Where HEAD left main; `null` where the lookup fails. */
      fork?: string | null;
      files: Readonly<Record<string, string>>;
    }): GitRead => {
      const names = new Map([
        ["HEAD^{commit}", head],
        ...(before === undefined
          ? []
          : ([["HEAD^^{commit}", before]] as const)),
        ...(main === null ? [] : ([["origin/main^{commit}", main]] as const)),
      ]);
      return ([command, ...rest]) => {
        if (command === "rev-parse") {
          const commit = names.get(rest.at(-1) ?? "");
          return { ok: commit !== undefined, out: commit ?? "" };
        }
        if (command === "merge-base") {
          return { ok: fork !== null, out: fork ?? "" };
        }
        const [, revision = ""] = rest;
        if (command === "ls-tree") {
          return revision === ABSENT
            ? { ok: false, out: "" }
            : { ok: true, out: Object.hasOwn(files, revision) ? PATH : "" };
        }
        const [at = ""] = (rest[0] ?? "").split(":");
        return { ok: Object.hasOwn(files, at), out: files[at] ?? "" };
      };
    };
    const at = (git: GitRead, revision = MAIN_TIP) =>
      surfaceFileAtBase({ git, revision, path: PATH });

    test("a base that holds the file is read", () => {
      expect(
        at(holding({ files: { [MAIN_TIP]: '{"exceptions":{}}' } })),
      ).toEqual({ ok: true, file: { exceptions: {} } });
    });

    test("no file at the base and none on main is the change that adds it", () => {
      expect(at(holding({ files: {} }))).toEqual({ ok: true, file: null });
      // The tested commit is main's tip and the commit before it has no
      // file: the tip is the commit that adds it.
      expect(
        at(
          holding({
            head: MAIN_TIP,
            before: MAIN_BEFORE,
            files: { [MAIN_TIP]: "{}" },
          }),
          MAIN_BEFORE,
        ),
      ).toEqual({ ok: true, file: null });
    });

    test("main's tip is compared with the file before it, whatever older base was named", () => {
      // The file came at MAIN_BEFORE; MAIN_TIP changes it, and the base
      // named is an older commit from before the file.
      const OLDER = sha("d");
      const git = holding({
        head: MAIN_TIP,
        before: MAIN_BEFORE,
        files: {
          [MAIN_BEFORE]: '{"exceptions":{}}',
          [MAIN_TIP]: '{"exceptions":{"a":{}}}',
        },
      });
      expect(at(git, OLDER)).toEqual({ ok: true, file: { exceptions: {} } });
      expect(
        at(holding({ head: MAIN_TIP, files: { [MAIN_TIP]: "{}" } }), OLDER),
      ).toEqual({
        ok: false,
        problem: "the commit before HEAD is not in this checkout",
      });
    });

    test("a base from before the file, once main has it, fails", () => {
      expect(at(holding({ files: { [MAIN_TIP]: "{}" } }), MAIN_BEFORE)).toEqual(
        {
          ok: false,
          problem: `origin/main has ${PATH} and the base ${MAIN_BEFORE} does not`,
        },
      );
    });

    test("a base without the file gives way to where the change left main, when that holds it", () => {
      // A change stacked on a branch cut before the file came.
      const STACKED_ON = sha("d");
      expect(
        at(
          holding({
            fork: MAIN_TIP,
            files: { [MAIN_TIP]: '{"exceptions":{"a":{}}}' },
          }),
          STACKED_ON,
        ),
      ).toEqual({ ok: true, file: { exceptions: { a: {} } } });
    });

    test("a base or a main that cannot be read fails", () => {
      expect(at(holding({ files: {} }), ABSENT).ok).toBe(false);
      expect(at(holding({ main: null, files: {} })).ok).toBe(false);
      expect(at(holding({ main: ABSENT, files: {} })).ok).toBe(false);
    });

    test("a fork that cannot be looked up or read fails, though main has no file", () => {
      const STACKED_ON = sha("d");
      expect(at(holding({ fork: null, files: {} }), STACKED_ON)).toEqual({
        ok: false,
        problem: "no merge base with origin/main",
      });
      expect(at(holding({ fork: ABSENT, files: {} }), STACKED_ON)).toEqual({
        ok: false,
        problem: `${ABSENT} cannot be read`,
      });
    });
  });

  test("without an event, a branch is compared with where it left main", () => {
    expect(
      surfaceBaseRevision({
        env: {},
        git: checkout({ head: BRANCH_TIP, history: HISTORY }),
        readEvent: noEvent,
      }),
    ).toEqual({ ok: true, revision: MAIN_TIP });
  });

  test("without an event, main is compared with the commit before it", () => {
    expect(
      surfaceBaseRevision({
        env: {},
        git: checkout({ head: MAIN_TIP, history: HISTORY }),
        readEvent: noEvent,
      }),
    ).toEqual({ ok: true, revision: MAIN_BEFORE });
  });

  test("a checkout with no commit before HEAD fails", () => {
    expect(
      surfaceBaseRevision({
        env: {},
        git: checkout({
          head: MAIN_TIP,
          history: { [MAIN_TIP]: [] },
        }),
        readEvent: noEvent,
      }),
    ).toEqual({
      ok: false,
      problem: "HEAD has no commit before it in this checkout",
    });
    expect(
      surfaceBaseRevision({
        env: {},
        git: checkout({
          head: BRANCH_TIP,
          main: ABSENT,
          history: { [BRANCH_TIP]: [] },
        }),
        readEvent: noEvent,
      }),
    ).toEqual({ ok: false, problem: "no merge base with origin/main" });
  });
});
