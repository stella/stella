import { describe, expect, test } from "bun:test";

import {
  type GitRead,
  surfaceBaseRevision,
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
}: {
  head: string;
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

  test("a merge group is compared with the queue's base, from the workflow or the payload", () => {
    const git = checkout({ head: BRANCH_TIP, history: HISTORY });
    expect(
      surfaceBaseRevision({
        env: {
          GITHUB_EVENT_NAME: "merge_group",
          MERGE_GROUP_BASE_SHA: MAIN_BEFORE,
        },
        git,
        readEvent: () => ({ merge_group: { base_sha: MAIN_TIP } }),
      }),
    ).toEqual({ ok: true, revision: MAIN_BEFORE });
    expect(
      surfaceBaseRevision({
        env: { GITHUB_EVENT_NAME: "merge_group", MERGE_GROUP_BASE_SHA: "" },
        git,
        readEvent: () => ({ merge_group: { base_sha: MAIN_TIP } }),
      }),
    ).toEqual({ ok: true, revision: MAIN_TIP });
  });

  test("a base the shallow checkout did not fetch fails", () => {
    const shallow = checkout({
      head: BRANCH_TIP,
      history: { [BRANCH_TIP]: [] },
    });
    for (const [GITHUB_EVENT_NAME, payload] of [
      ["push", { before: ABSENT }],
      ["pull_request", { pull_request: { base: { sha: ABSENT } } }],
      ["merge_group", { merge_group: { base_sha: ABSENT } }],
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

  test("a handed-down base is used only when it is a commit before HEAD", () => {
    const git = checkout({ head: BRANCH_TIP, history: HISTORY });
    const event = {
      GITHUB_EVENT_NAME: "pull_request",
    };
    const readEvent = () => ({ pull_request: { base: { sha: MAIN_TIP } } });
    expect(
      surfaceBaseRevision({
        env: { ...event, RATCHET_BASE_REF: MAIN_BEFORE },
        git,
        readEvent,
      }),
    ).toEqual({ ok: true, revision: MAIN_BEFORE });
    // The tested commit itself, another history, a commit not fetched: the
    // event decides instead.
    for (const RATCHET_BASE_REF of [BRANCH_TIP, ELSEWHERE, ABSENT]) {
      expect(
        surfaceBaseRevision({
          env: { ...event, RATCHET_BASE_REF },
          git,
          readEvent,
        }),
      ).toEqual({ ok: true, revision: MAIN_TIP });
    }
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
