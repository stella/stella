import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { assertProperty, drawPropertySamples } from "@stll/property-testing";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import {
  assertReleaseQueueHistory,
  formatReleaseQueueHistoryNotice,
  MAX_RELEASE_HISTORY_COMMITS,
  parseOptions,
  previousRelease,
  releaseCommitHistoryQuery,
  ReleaseQueueHistoryError,
  releaseQueueHistoryWarning,
  runPreviousReleaseCli,
  runReleaseQueueHistoryCli,
} from "./check-release-queue-history";

const BASE_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FIRST_SHA = "1111111111111111111111111111111111111111";
const SECOND_SHA = "2222222222222222222222222222222222222222";
const THIRD_SHA = "3333333333333333333333333333333333333333";
const FOURTH_SHA = "4444444444444444444444444444444444444444";

// GitHub reports an unmerged pull request with no merge commit or date.
type FakePullRequest = {
  html_url: string;
  merge_commit_sha: string | null;
  merged_at: string | null;
  number: number;
  title: string;
};

const pullRequest = (number: number, sha: string): FakePullRequest => ({
  html_url: `https://github.com/stella/stella/pull/${String(number)}`,
  merge_commit_sha: sha,
  merged_at: "2026-10-01T00:00:00Z",
  number,
  title: `Change ${String(number)}`,
});

// `reason` is unknown so a test can return a value GitHub never should.
type TimelineEvent = { __typename: string; reason?: unknown };

const ADDED_EVENT: TimelineEvent = { __typename: "AddedToMergeQueueEvent" };
const MERGED_EVENT: TimelineEvent = { __typename: "MergedEvent" };
const removedEvent = (reason: unknown): TimelineEvent => ({
  __typename: "RemovedFromMergeQueueEvent",
  reason,
});

const QUEUED = [ADDED_EVENT, MERGED_EVENT];
const DIRECT = [MERGED_EVENT];
const REMOVED = [ADDED_EVENT, removedEvent("manual"), MERGED_EVENT];

const timelineItems = (
  events: readonly TimelineEvent[],
  hasPreviousPage = false,
) => ({
  nodes: events,
  pageInfo: { hasPreviousPage },
});

const mergeGroupSuite = (
  overrides: { conclusion?: string; event?: string; path?: string } = {},
) => ({
  conclusion: overrides.conclusion ?? "SUCCESS",
  workflowRun: {
    event: overrides.event ?? "merge_group",
    file: { path: overrides.path ?? ".github/workflows/ci.yml" },
  },
});

const MAIN_TIP_SHA = "9999999999999999999999999999999999999999";

const heavyRun = (sha: string, headSha: string, event: string) => ({
  conclusion: "success",
  display_title: `Main heavy suites ${sha}`,
  event,
  head_sha: headSha,
});

type FakeOptions = {
  commits?: readonly string[];
  direct?: readonly number[];
  heavyEvent?: string;
  heavyHeadSha?: string;
  heavySha?: string | null;
  missingPullRequestFor?: readonly string[];
  pullRequestsFor?: (sha: string, index: number) => FakePullRequest[];
  eventsFor?: (number: number) => readonly TimelineEvent[];
  removed?: readonly number[];
  truncated?: readonly number[];
  dispatchPages?: readonly (readonly object[])[];
  fourCommits?: boolean;
  successfulMergeGroupShas?: readonly string[];
  // Check suite pages per commit; the batched query carries the first page.
  checkSuitePages?: Readonly<Record<string, readonly (readonly object[])[]>>;
  // Rewrites one commit's node in the batched answer, to corrupt it.
  rewriteCommit?: (sha: string, node: Record<string, unknown>) => unknown;
  // Rewrites the whole batched answer.
  rewriteHistory?: (payload: Record<string, unknown>) => unknown;
};

const HEAVY_COMMIT_ENDPOINT =
  /^actions\/workflows\/main-heavy\.yml\/runs\?head_sha=(\w+)&event=(push|schedule)&status=success&per_page=1&page=1$/u;
const HEAVY_DISPATCH_ENDPOINT =
  /^actions\/workflows\/main-heavy\.yml\/runs\?event=workflow_dispatch&status=success&per_page=100&page=(\d+)$/u;
const HISTORY_ALIAS = /c(\d+): object\(oid: "([0-9a-f]{40})"\)/gu;

const fillerRuns = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    heavyRun(String(index).padEnd(40, "f"), MAIN_TIP_SHA, "workflow_dispatch"),
  );

const DEFAULT_NUMBERS: Readonly<Record<string, number>> = {
  [FIRST_SHA]: 101,
  [SECOND_SHA]: 202,
  [THIRD_SHA]: 303,
  [FOURTH_SHA]: 404,
};

const fakeCommand = ({
  commits,
  direct = [],
  heavyEvent = "workflow_dispatch",
  heavyHeadSha = MAIN_TIP_SHA,
  heavySha = null,
  missingPullRequestFor = [],
  pullRequestsFor,
  eventsFor,
  removed = [],
  dispatchPages,
  fourCommits = false,
  successfulMergeGroupShas = [THIRD_SHA],
  checkSuitePages = {},
  rewriteCommit = (_sha, node) => node,
  rewriteHistory = (payload) => payload,
  truncated = [],
}: FakeOptions = {}) => {
  const historyRequests: string[][] = [];
  const checkSuiteRequests: string[] = [];
  const dispatchRequests: string[] = [];
  const heavyRequests: string[] = [];
  const history = commits ?? [
    FIRST_SHA,
    SECOND_SHA,
    THIRD_SHA,
    ...(fourCommits ? [FOURTH_SHA] : []),
  ];
  const pullRequestsOf = (sha: string): FakePullRequest[] => {
    if (missingPullRequestFor.includes(sha)) {
      return [];
    }
    if (pullRequestsFor) {
      return pullRequestsFor(sha, history.indexOf(sha));
    }
    const number = DEFAULT_NUMBERS[sha];
    return number === undefined ? [] : [pullRequest(number, sha)];
  };
  const eventsOf = (number: number): readonly TimelineEvent[] => {
    if (eventsFor) {
      return eventsFor(number);
    }
    if (direct.includes(number)) {
      return DIRECT;
    }
    return removed.includes(number) ? REMOVED : QUEUED;
  };
  const suitePagesOf = (sha: string): readonly (readonly object[])[] =>
    checkSuitePages[sha] ?? [
      successfulMergeGroupShas.includes(sha) ? [mergeGroupSuite()] : [],
    ];
  const suitePage = (sha: string, page: number) => {
    const pages = suitePagesOf(sha);
    const hasNextPage = page < pages.length - 1;
    return {
      nodes: pages[page] ?? [],
      pageInfo: {
        endCursor: hasNextPage ? `page${String(page + 1)}` : null,
        hasNextPage,
      },
    };
  };
  const commitNode = (sha: string): Record<string, unknown> => ({
    associatedPullRequests: {
      nodes: pullRequestsOf(sha).map((entry) => ({
        mergeCommit:
          entry.merge_commit_sha === null
            ? null
            : { oid: entry.merge_commit_sha },
        mergedAt: entry.merged_at,
        number: entry.number,
        timelineItems: timelineItems(
          eventsOf(entry.number),
          truncated.includes(entry.number),
        ),
        title: entry.title,
        url: entry.html_url,
      })),
      pageInfo: { hasNextPage: false },
    },
    checkSuites: suitePage(sha, 0),
    oid: sha,
  });
  const argument = (command: readonly string[], name: string) =>
    command
      .find((entry) => entry.startsWith(`${name}=`))
      ?.slice(name.length + 1);

  const run = (command: readonly string[]): string => {
    if (command.at(0) === "git" && command.at(1) === "rev-parse") {
      return BASE_SHA;
    }
    if (command.at(0) === "git" && command.at(1) === "rev-list") {
      return history.join("\n");
    }
    if (command.at(0) === "git" && command.at(1) === "show") {
      const sha = command.at(-1) ?? "";
      return sha === SECOND_SHA
        ? "2222222 Direct release adjustment"
        : `${sha.slice(0, 7)} Direct change`;
    }
    const query = argument(command, "query");
    if (
      command.at(3) === "graphql" &&
      query?.includes("ReleaseCommitHistory")
    ) {
      const repository: Record<string, unknown> = {};
      const shas: string[] = [];
      for (const [, index, sha] of query.matchAll(HISTORY_ALIAS)) {
        if (index !== undefined && sha !== undefined) {
          shas.push(sha);
          repository[`c${index}`] = rewriteCommit(sha, commitNode(sha));
        }
      }
      historyRequests.push(shas);
      return JSON.stringify(rewriteHistory({ data: { repository } }));
    }
    if (
      command.at(3) === "graphql" &&
      query?.includes("ReleaseCommitCheckSuites")
    ) {
      const sha = argument(command, "oid") ?? "";
      const after = argument(command, "after") ?? "";
      checkSuiteRequests.push(`${sha}@${after}`);
      return JSON.stringify({
        data: {
          repository: {
            object: {
              checkSuites: suitePage(sha, Number(after.slice("page".length))),
            },
          },
        },
      });
    }
    const endpoint = command.at(-1)?.replace("repos/stella/stella/", "");
    const heavyRuns =
      heavySha === null ? [] : [heavyRun(heavySha, heavyHeadSha, heavyEvent)];
    const heavyCommit = endpoint ? HEAVY_COMMIT_ENDPOINT.exec(endpoint) : null;
    if (endpoint && heavyCommit) {
      heavyRequests.push(endpoint);
      return JSON.stringify({
        workflow_runs: heavyRuns.filter(
          (entry) =>
            entry.head_sha === heavyCommit[1] && entry.event === heavyCommit[2],
        ),
      });
    }
    const heavyDispatch = endpoint
      ? HEAVY_DISPATCH_ENDPOINT.exec(endpoint)
      : null;
    if (endpoint && heavyDispatch) {
      dispatchRequests.push(endpoint);
      return JSON.stringify({
        workflow_runs:
          dispatchPages?.[Number(heavyDispatch[1]) - 1] ??
          heavyRuns.filter((entry) => entry.event === "workflow_dispatch"),
      });
    }
    throw new Error(`Unexpected command: ${command.join(" ")}`);
  };
  return Object.assign(run, {
    checkSuiteRequests,
    dispatchRequests,
    heavyRequests,
    historyRequests,
  });
};

const check = (command: (command: readonly string[]) => string) =>
  assertReleaseQueueHistory({
    baseSha: BASE_SHA,
    command,
    ghRetryScript: "/fake/gh-retry.sh",
    previousTag: "v1.2.3",
  });

describe("release queue history", () => {
  test("allows a merge queue batch when only its tip has a merge-group run", () => {
    expect(() => check(fakeCommand())).not.toThrow();
  });

  test("reads the whole history in one query, with no per-commit or per-pull-request read", () => {
    const command = fakeCommand();

    expect(check(command).validated).toBeTrue();
    expect(command.historyRequests).toEqual([
      [FIRST_SHA, SECOND_SHA, THIRD_SHA],
    ]);
    expect(command.checkSuiteRequests).toEqual([]);
  });

  test("covers a batch by a run three commits ahead", () => {
    const command = fakeCommand({
      fourCommits: true,
      successfulMergeGroupShas: [FOURTH_SHA],
    });

    expect(check(command).validated).toBeTrue();
  });

  test("does not cover a batch by a run four commits ahead", () => {
    const fifthSha = "5555555555555555555555555555555555555555";
    const report = check(
      fakeCommand({
        commits: [FIRST_SHA, SECOND_SHA, THIRD_SHA, FOURTH_SHA, fifthSha],
        pullRequestsFor: (sha, index) => [pullRequest(100 + index, sha)],
        successfulMergeGroupShas: [fifthSha],
      }),
    );

    expect(report.bypassingPullRequests.map(({ number }) => number)).toEqual([
      100,
    ]);
  });

  test("splits a long history into queries of twenty-five commits", () => {
    const commits = Array.from({ length: 120 }, (_, index) =>
      (index + 1).toString(16).padStart(40, "a"),
    );
    const command = fakeCommand({
      commits,
      pullRequestsFor: (sha, index) => [pullRequest(1000 + index, sha)],
      successfulMergeGroupShas: commits,
    });

    expect(check(command).validated).toBeTrue();
    expect(command.historyRequests.map((batch) => batch.length)).toEqual([
      25, 25, 25, 25, 20,
    ]);
    expect(command.historyRequests.flat()).toEqual(commits);
  });

  test("reads a history at the commit cap and fails closed above it", () => {
    const history = (length: number) =>
      Array.from({ length }, (_, index) =>
        (index + 1).toString(16).padStart(40, "d"),
      );
    const atCap = history(MAX_RELEASE_HISTORY_COMMITS);
    const atCapCommand = fakeCommand({
      commits: atCap,
      pullRequestsFor: (sha, index) => [pullRequest(1000 + index, sha)],
      successfulMergeGroupShas: atCap,
    });
    expect(check(atCapCommand).validated).toBeTrue();
    expect(atCapCommand.historyRequests.flat()).toEqual(atCap);

    const overCap = fakeCommand({
      commits: history(MAX_RELEASE_HISTORY_COMMITS + 1),
    });
    const rangeReads: string[][] = [];
    const recorded = (command: readonly string[]) => {
      if (command[0] === "git" && command[1] === "rev-list") {
        rangeReads.push([...command]);
      }
      return overCap(command);
    };
    expect(() => check(recorded)).toThrow(
      `holds more than ${String(MAX_RELEASE_HISTORY_COMMITS)} first-parent commits`,
    );
    // The listing itself stops one past the cap, and GitHub is never asked.
    expect(rangeReads.map((command) => command.slice(2))).toEqual([
      [
        "--reverse",
        "--first-parent",
        `--max-count=${String(MAX_RELEASE_HISTORY_COMMITS + 1)}`,
        `v1.2.3..${BASE_SHA}`,
      ],
    ]);
    expect(overCap.historyRequests).toEqual([]);
    // Advisory callers get the reason as a warning, not a failure.
    expect(
      releaseQueueHistoryWarning(
        () => ({ baseSha: BASE_SHA, previousTag: "v1.2.3" }),
        (options) =>
          assertReleaseQueueHistory({ ...options, command: overCap }),
      ),
    ).toContain(`more than ${String(MAX_RELEASE_HISTORY_COMMITS)}`);
  });

  test("pages through check suites until the merge-group run appears", () => {
    const filler = Array.from({ length: 3 }, () =>
      mergeGroupSuite({ event: "push" }),
    );
    const command = fakeCommand({
      checkSuitePages: {
        [THIRD_SHA]: [
          filler,
          [mergeGroupSuite({ path: ".github/workflows/cla.yml" })],
          [mergeGroupSuite()],
        ],
      },
    });

    expect(check(command).validated).toBeTrue();
    expect(command.checkSuiteRequests).toEqual([
      `${THIRD_SHA}@page1`,
      `${THIRD_SHA}@page2`,
    ]);
  });

  test("counts only a successful ci.yml merge_group suite as a merge-group run", () => {
    for (const suite of [
      mergeGroupSuite({ conclusion: "FAILURE" }),
      mergeGroupSuite({ event: "push" }),
      mergeGroupSuite({ path: ".github/workflows/cla.yml" }),
      { conclusion: "SUCCESS", workflowRun: null },
    ]) {
      const report = check(
        fakeCommand({ checkSuitePages: { [THIRD_SHA]: [[suite]] } }),
      );
      expect(report.validated, JSON.stringify(suite)).toBeFalse();
    }
  });

  test("fails closed when the check suites run past the page limit", () => {
    const command = fakeCommand({
      checkSuitePages: { [THIRD_SHA]: Array.from({ length: 21 }, () => []) },
    });

    expect(() => check(command)).toThrow(
      `Check suites for ${THIRD_SHA} exceed 20 pages of 50`,
    );
  });

  test("fails closed on a missing, cut or malformed commit in the batched answer", () => {
    const cases: [string, FakeOptions][] = [
      ["unknown commit", { rewriteCommit: () => null }],
      [
        "another commit's node",
        { rewriteCommit: (_sha, node) => ({ ...node, oid: BASE_SHA }) },
      ],
      [
        "more associated pull requests than one page",
        {
          rewriteCommit: (_sha, node) => ({
            ...node,
            associatedPullRequests: {
              nodes: [],
              pageInfo: { hasNextPage: true },
            },
          }),
        },
      ],
      [
        "pull request without a number",
        {
          rewriteCommit: (_sha, node) => ({
            ...node,
            associatedPullRequests: {
              nodes: [
                { title: "x", url: "u", mergedAt: null, mergeCommit: null },
              ],
              pageInfo: { hasNextPage: false },
            },
          }),
        },
      ],
    ];
    for (const [label, options] of cases) {
      expect(() => check(fakeCommand(options)), label).toThrow(
        `Pull requests for ${FIRST_SHA} returned an unexpected payload`,
      );
    }
  });

  test("fails closed on malformed check suites", () => {
    expect(() =>
      check(
        fakeCommand({
          rewriteCommit: (sha, node) =>
            sha === THIRD_SHA ? { ...node, checkSuites: { nodes: [] } } : node,
        }),
      ),
    ).toThrow(`Check suites for ${THIRD_SHA} returned an unexpected payload`);
    expect(() =>
      check(
        fakeCommand({
          checkSuitePages: {
            [THIRD_SHA]: [[{ conclusion: "SUCCESS", workflowRun: {} }]],
          },
        }),
      ),
    ).toThrow(`Check suites for ${THIRD_SHA} returned an unexpected payload`);
  });

  test("fails closed on a GraphQL answer that carries errors or no data", () => {
    for (const rewriteHistory of [
      (payload: Record<string, unknown>) => ({
        ...payload,
        errors: [{ message: "timeout" }],
      }),
      () => ({ errors: [{ message: "timeout" }] }),
      () => [],
    ]) {
      expect(() => check(fakeCommand({ rewriteHistory }))).toThrow(
        "returned an unexpected payload",
      );
    }
  });

  test("never inlines anything but a full SHA into the query", () => {
    expect(() => releaseCommitHistoryQuery([`${FIRST_SHA}") { x }`])).toThrow(
      ReleaseQueueHistoryError,
    );
    expect(() => releaseCommitHistoryQuery([BASE_SHA.toUpperCase()])).toThrow(
      ReleaseQueueHistoryError,
    );
  });

  test("CLI warns when the dispatch listing exceeds the page limit", () => {
    const command = fakeCommand({
      dispatchPages: Array.from({ length: 25 }, () => fillerRuns(100)),
    });
    const warnings: string[] = [];

    const exitCode = runReleaseQueueHistoryCli(
      ["--from", "v1.2.3", "--base", BASE_SHA],
      (message) => {
        warnings.push(message);
        return true;
      },
      () => check(command),
    );

    expect(exitCode).toBe(0);
    expect(warnings).toEqual([
      "::warning::Release queue history could not be checked: Successful main-heavy.yml dispatch runs exceed 20 pages of 100",
    ]);
    expect(command.dispatchRequests).toHaveLength(20);
  });

  test("accepts a green heavy base without inspecting queue history", () => {
    const command = fakeCommand({ heavySha: BASE_SHA, truncated: [101] });

    expect(() => check(command)).not.toThrow();
    expect(command.heavyRequests).toHaveLength(2);
    expect(command.dispatchRequests).toHaveLength(1);
    expect(command.historyRequests).toHaveLength(0);
  });

  test("accepts a push run of main heavy whose head is the base", () => {
    const command = fakeCommand({
      heavyEvent: "push",
      heavyHeadSha: BASE_SHA,
      heavySha: MAIN_TIP_SHA,
      truncated: [101],
    });

    expect(() => check(command)).not.toThrow();
    expect(command.historyRequests).toHaveLength(0);
  });

  test("refuses a dispatched heavy run on the base that tested another commit", () => {
    const command = fakeCommand({
      heavyHeadSha: BASE_SHA,
      heavySha: MAIN_TIP_SHA,
      truncated: [101],
    });

    expect(() => check(command)).toThrow(ReleaseQueueHistoryError);
    expect(command.historyRequests.length).toBeGreaterThan(0);
  });

  test("fails closed on a truncated timeline without a green heavy base", () => {
    const run = () => check(fakeCommand({ truncated: [101] }));

    expect(run).toThrow(ReleaseQueueHistoryError);
    expect(run).toThrow(
      "Timeline for pull request #101 returned an unexpected payload",
    );
  });

  test("reports queued merges with no successful merge-group run", () => {
    const report = check(fakeCommand({ successfulMergeGroupShas: [] }));

    expect(report.validated).toBeFalse();
    expect(report.bypassingPullRequests.map(({ number }) => number)).toEqual([
      101, 202, 303,
    ]);
  });

  test("does not carry merge-group validation across a direct push", () => {
    const report = check(fakeCommand({ missingPullRequestFor: [SECOND_SHA] }));

    expect(report.validated).toBeFalse();
    expect(report.bypassingPullRequests.map(({ number }) => number)).toEqual([
      101,
    ]);
    expect(report.commitsWithoutPullRequest).toEqual([
      "2222222 Direct release adjustment",
    ]);
  });

  test("reports a pull request removed from the queue before a direct merge", () => {
    const report = check(fakeCommand({ removed: [202] }));

    expect(report.validated).toBeFalse();
    expect(report.bypassingPullRequests.map(({ number }) => number)).toEqual([
      101, 202,
    ]);
    expect(formatReleaseQueueHistoryNotice(report)).toContain(
      "gh workflow run main-heavy.yml --ref main -f sha=<release-sha> -f release_candidate=true",
    );
  });

  test("reports an administrator merge with no queue events", () => {
    const report = check(fakeCommand({ direct: [303] }));

    expect(report.validated).toBeFalse();
    expect(report.bypassingPullRequests.map(({ number }) => number)).toEqual([
      101, 202, 303,
    ]);
  });

  test("allows a direct merge after the base passed main heavy", () => {
    expect(() =>
      check(fakeCommand({ direct: [202], heavySha: BASE_SHA })),
    ).not.toThrow();
  });

  test("reports a commit without an associated merged pull request", () => {
    const report = check(fakeCommand({ missingPullRequestFor: [SECOND_SHA] }));

    expect(report.validated).toBeFalse();
    expect(report.commitsWithoutPullRequest).toEqual([
      "2222222 Direct release adjustment",
    ]);
  });

  test("allows a commit without a pull request after the base passed main heavy", () => {
    expect(() =>
      check(
        fakeCommand({
          heavySha: BASE_SHA,
          missingPullRequestFor: [SECOND_SHA],
        }),
      ),
    ).not.toThrow();
  });

  test("reports when main heavy succeeded only on an older commit", () => {
    const olderSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    const report = check(fakeCommand({ direct: [202], heavySha: olderSha }));
    expect(report.validated).toBeFalse();
    expect(report.bypassingPullRequests.map(({ number }) => number)).toEqual([
      101, 202,
    ]);
  });

  test("CLI exits successfully and warns for unvalidated history", () => {
    const warnings: string[] = [];
    const exitCode = runReleaseQueueHistoryCli(
      ["--from", "v1.2.3", "--base", BASE_SHA],
      (message) => {
        warnings.push(message);
        return true;
      },
      () => check(fakeCommand({ direct: [303] })),
    );

    expect(exitCode).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings.at(0)).toContain("::warning::Release history");
    expect(warnings.at(0)).toContain("#303 Change 303");
  });

  test("an unreadable history is a warning, not a failure, for every caller", () => {
    const warning = releaseQueueHistoryWarning(
      () => ({ baseSha: BASE_SHA, previousTag: "v1.2.3" }),
      () => {
        throw new ReleaseQueueHistoryError(
          "Dispatch run listing exceeded 20 pages",
        );
      },
    );

    expect(warning).toBe(
      "Release queue history could not be checked: Dispatch run listing exceeded 20 pages",
    );
  });

  test("validated history produces no warning", () => {
    expect(
      releaseQueueHistoryWarning(
        () => ({ baseSha: BASE_SHA, previousTag: "v1.2.3" }),
        () => ({
          validated: true,
          bypassingPullRequests: [],
          commitsWithoutPullRequest: [],
        }),
      ),
    ).toBeNull();
  });
});

// The verdict the per-commit and per-pull-request reads gave, stated over a
// history model: a merged pull request is covered when it was in the merge
// queue at its merge and a successful merge-group run sits on its commit or
// on one of the next three, with only queued merges in between.
type ModelCommit =
  | { kind: "direct"; mergeGroup: boolean }
  | {
      kind: "pullRequest";
      timeline: "queued" | "direct" | "removed" | "requeued";
      // Another pull request GitHub associates with the commit, merged
      // elsewhere: it never counts for this commit.
      foreign: boolean;
      mergeGroup: boolean;
    };

const MODEL_TIMELINES = {
  direct: DIRECT,
  queued: QUEUED,
  removed: REMOVED,
  requeued: [
    ADDED_EVENT,
    removedEvent("failed_checks"),
    ADDED_EVENT,
    MERGED_EVENT,
  ],
};

const modelSha = (index: number) => (index + 1).toString(16).padStart(40, "c");
const modelNumber = (index: number) => 1000 + index;
const FOREIGN_OFFSET = 50_000;

const specifiedReport = (commits: readonly ModelCommit[]) => {
  const queued = (index: number) => {
    const commit = commits[index];
    return (
      commit?.kind === "pullRequest" &&
      (commit.timeline === "queued" || commit.timeline === "requeued")
    );
  };
  const covered = (index: number) =>
    [0, 1, 2, 3].some(
      (ahead) =>
        index + ahead < commits.length &&
        Array.from({ length: ahead + 1 }, (_, step) => index + step).every(
          queued,
        ) &&
        commits[index + ahead]?.mergeGroup === true,
    );
  const bypassing = commits.flatMap((commit, index) =>
    commit.kind === "pullRequest" && !covered(index)
      ? [modelNumber(index)]
      : [],
  );
  const withoutPullRequest = commits.flatMap((commit, index) =>
    commit.kind === "direct"
      ? [`${modelSha(index).slice(0, 7)} Direct change`]
      : [],
  );
  return {
    bypassing,
    validated: bypassing.length === 0 && withoutPullRequest.length === 0,
    withoutPullRequest,
  };
};

const modelCommit: fc.Arbitrary<ModelCommit> = fc.oneof(
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("direct" as const),
      mergeGroup: fc.boolean(),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("pullRequest" as const),
      timeline: fc.constantFrom("queued", "direct", "removed", "requeued"),
      foreign: fc.boolean(),
      mergeGroup: fc.boolean(),
    }),
  },
);

describe("batched release history", () => {
  test("gives the per-pull-request verdict on every history, across query boundaries", async () => {
    const samples = await drawPropertySamples(
      fc.array(modelCommit, { maxLength: 130 }),
      { numRuns: 40 },
    );
    for (const { label, value: commits } of samples) {
      const shas = commits.map((_, index) => modelSha(index));
      const command = fakeCommand({
        commits: shas,
        eventsFor: (number) => {
          const commit = commits[number - modelNumber(0)];
          return number < FOREIGN_OFFSET && commit?.kind === "pullRequest"
            ? MODEL_TIMELINES[commit.timeline]
            : DIRECT;
        },
        pullRequestsFor: (sha, index) => {
          const commit = commits[index];
          if (commit?.kind !== "pullRequest") {
            return [];
          }
          const own = pullRequest(modelNumber(index), sha);
          return commit.foreign
            ? [
                {
                  ...pullRequest(FOREIGN_OFFSET + index, sha),
                  merge_commit_sha: BASE_SHA,
                },
                own,
              ]
            : [own];
        },
        successfulMergeGroupShas: shas.filter(
          (_, index) => commits[index]?.mergeGroup === true,
        ),
      });
      const report = check(command);
      const expected = specifiedReport(commits);

      expect(
        report.bypassingPullRequests.map(({ number }) => number),
        label,
      ).toEqual(expected.bypassing);
      expect(report.commitsWithoutPullRequest, label).toEqual(
        expected.withoutPullRequest,
      );
      expect(report.validated, label).toBe(expected.validated);
      expect(command.historyRequests, label).toHaveLength(
        Math.ceil(commits.length / 25),
      );
    }
  });
});

// Every reason but "merged" ends the membership, known to GitHub today or not.
const otherRemovalReason = fc.oneof(
  fc.constantFrom("failed_checks", "manual", "merge_conflict", "MERGED"),
  fc.string({ minLength: 1 }).filter((reason) => reason !== "merged"),
);

const UNEXPECTED_TIMELINE =
  "Timeline for pull request #101 returned an unexpected payload";

describe("merge queue membership", () => {
  const historyOf = (events: readonly TimelineEvent[]) =>
    check(
      fakeCommand({
        commits: [FIRST_SHA],
        eventsFor: () => events,
        successfulMergeGroupShas: [FIRST_SHA],
      }),
    );

  test("the query reads why a pull request left the queue", () => {
    expect(releaseCommitHistoryQuery([FIRST_SHA])).toContain(
      "... on RemovedFromMergeQueueEvent { reason }",
    );
  });

  test("depends on the removal reasons, not on the order of the final events", async () => {
    await assertProperty(
      "depends on the removal reasons, not on the order of the final events",
      fc.property(
        fc.array(otherRemovalReason, { maxLength: 4 }),
        fc.oneof(
          otherRemovalReason.chain((reason) =>
            fc.constantFrom(
              {
                events: [ADDED_EVENT, removedEvent(reason), MERGED_EVENT],
                queued: false,
              },
              {
                events: [ADDED_EVENT, MERGED_EVENT, removedEvent(reason)],
                queued: false,
              },
            ),
          ),
          fc.constantFrom(
            { events: [MERGED_EVENT], queued: false },
            { events: [removedEvent("merged"), MERGED_EVENT], queued: false },
            { events: [ADDED_EVENT, MERGED_EVENT], queued: true },
            {
              events: [ADDED_EVENT, removedEvent("merged"), MERGED_EVENT],
              queued: true,
            },
            {
              events: [ADDED_EVENT, MERGED_EVENT, removedEvent("merged")],
              queued: true,
            },
          ),
        ),
        (earlierRemovals, { events, queued }) => {
          const report = historyOf([
            ...earlierRemovals.flatMap((reason) => [
              ADDED_EVENT,
              removedEvent(reason),
            ]),
            ...events,
          ]);
          expect(report.validated).toBe(queued);
          expect(
            report.bypassingPullRequests.map(({ number }) => number),
          ).toEqual(queued ? [] : [101]);
        },
      ),
    );
  });

  test.each([undefined, null, "", 1, {}])(
    "fails closed on the removal reason %p",
    (reason) => {
      for (const events of [
        [ADDED_EVENT, removedEvent(reason), MERGED_EVENT],
        [ADDED_EVENT, MERGED_EVENT, removedEvent(reason)],
      ]) {
        expect(() => historyOf(events)).toThrow(UNEXPECTED_TIMELINE);
      }
    },
  );

  test.each([
    ["a second merge", MERGED_EVENT],
    ["a queue entry", ADDED_EVENT],
    ["an unknown event", { __typename: "ReopenedEvent" }],
  ])("fails closed on %s after the merge", (_name, event) => {
    expect(() => historyOf([ADDED_EVENT, MERGED_EVENT, event])).toThrow(
      UNEXPECTED_TIMELINE,
    );
  });
});

describe("release queue history options", () => {
  test("parses both options in either order", () => {
    const expected = {
      baseSha: BASE_SHA,
      previousTag: "v1.2.3",
      strict: false,
    };

    expect(parseOptions(["--from", "v1.2.3", "--base", BASE_SHA])).toEqual(
      expected,
    );
    expect(parseOptions(["--base", BASE_SHA, "--from", "v1.2.3"])).toEqual(
      expected,
    );
  });

  test("rejects an option value that looks like a flag", () => {
    for (const args of [
      ["--from", "--base", "--base", BASE_SHA],
      ["--from", "v1.2.3", "--base", "--from"],
    ]) {
      expect(() => parseOptions(args)).toThrow("Usage:");
    }
  });

  test("parses strict mode and the checkout to read", () => {
    expect(
      parseOptions([
        "--require",
        "--from",
        "v1.2.3",
        "--base",
        BASE_SHA,
        "--repo-dir",
        "/checkout",
      ]),
    ).toEqual({
      baseSha: BASE_SHA,
      previousTag: "v1.2.3",
      strict: true,
      repoDir: "/checkout",
    });
  });

  test("leaves the previous tag to the history when --from is omitted", () => {
    expect(parseOptions(["--base", BASE_SHA])).toEqual({
      baseSha: BASE_SHA,
      strict: false,
    });
  });

  test("rejects unknown, repeated or missing options", () => {
    for (const args of [
      ["--from", "v1.2.3"],
      ["--from", "v1.2.3", "--base", BASE_SHA, "--extra"],
      ["--from", "v1.2.3", "--base", BASE_SHA, "--require", "--require"],
      ["--from", "v1.2.3", "--from", "v1.2.4", "--base", BASE_SHA],
      ["--from", "v1.2.3", "--base", BASE_SHA, "--repo-dir"],
    ]) {
      expect(() => parseOptions(args)).toThrow("Usage:");
    }
  });
});

describe("strict release queue history", () => {
  const STRICT_ARGS = ["--require", "--from", "v1.2.3", "--base", BASE_SHA];
  const runStrict = (
    args: readonly string[],
    command: ReturnType<typeof fakeCommand>,
  ) => {
    const lines: string[] = [];
    const exitCode = runReleaseQueueHistoryCli(
      args,
      (message) => {
        lines.push(message);
        return true;
      },
      (options) =>
        assertReleaseQueueHistory({
          ...options,
          command,
          ghRetryScript: "/fake/gh-retry.sh",
        }),
    );
    return { exitCode, lines };
  };

  test("passes silently when the queue validated every commit", () => {
    expect(runStrict(STRICT_ARGS, fakeCommand())).toEqual({
      exitCode: 0,
      lines: [],
    });
  });

  test("fails with an error naming a pull request that bypassed the queue", () => {
    const { exitCode, lines } = runStrict(
      STRICT_ARGS,
      fakeCommand({ direct: [303] }),
    );

    expect(exitCode).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines.at(0)).toStartWith("::error::Release history");
    expect(lines.at(0)).toContain("#303 Change 303");
  });

  test("fails for a commit without a merged pull request", () => {
    const { exitCode, lines } = runStrict(
      STRICT_ARGS,
      fakeCommand({ missingPullRequestFor: [SECOND_SHA] }),
    );

    expect(exitCode).toBe(1);
    expect(lines.at(0)).toContain("2222222 Direct release adjustment");
  });

  test("a green heavy run on the base does not excuse a bypass", () => {
    const command = fakeCommand({ direct: [202], heavySha: BASE_SHA });

    expect(runStrict(STRICT_ARGS, command).exitCode).toBe(1);
    expect(command.heavyRequests).toHaveLength(0);
    expect(command.dispatchRequests).toHaveLength(0);
  });

  test("fails when the history cannot be read", () => {
    const { exitCode, lines } = runStrict(
      STRICT_ARGS,
      fakeCommand({ truncated: [101] }),
    );

    expect(exitCode).toBe(1);
    expect(lines.at(0)).toStartWith(
      "::error::Release queue history could not be checked:",
    );
  });

  test("fails on unusable arguments", () => {
    const { exitCode, lines } = runStrict(
      ["--require", "--from", "v1.2.3"],
      fakeCommand(),
    );

    expect(exitCode).toBe(1);
    expect(lines.at(0)).toContain("Usage:");
  });

  test("the same unvalidated history stays advisory without --require", () => {
    const { exitCode, lines } = runStrict(
      ["--from", "v1.2.3", "--base", BASE_SHA],
      fakeCommand({ direct: [303] }),
    );

    expect(exitCode).toBe(0);
    expect(lines.at(0)).toStartWith("::warning::Release history");
  });
});

const REPOSITORY_ROOT = nodePath.resolve(import.meta.dirname, "..");
const historyRoots: string[] = [];

afterEach(() => {
  for (const root of historyRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const git = (cwd: string) => (command: readonly string[]) => {
  const result = Bun.spawnSync([...command], {
    cwd,
    stderr: "pipe",
    stdout: "pipe",
  });
  if (!result.success) {
    throw new Error(`${command.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
};

// One linear main history: each step either lands an ordinary change or a
// version commit, and a version commit is tagged or left untagged (superseded
// by the next one).
type Step = { kind: "change" } | { kind: "version"; tagged: boolean };

type BuiltHistory = {
  // The history's tip, the base a release is prepared from.
  base: string;
  // The last tag on a commit before the base, read from the steps.
  expectedTag: string;
};

const COMMITTER = `Release <release@example.com> ${String(
  Date.parse("2026-10-01T00:00:00Z") / 1000,
)} +0000`;

const fastImportData = (text: string) =>
  `data ${String(Buffer.byteLength(text))}\n${text}\n`;

// Every history becomes its own root branch of one fixture repository, written
// by a single `git fast-import`. Each history numbers its releases under its
// own major version, so no tag is shared and none is reachable from another.
const buildHistories = (histories: readonly (readonly Step[])[]) => {
  const root = mkdtempSync(nodePath.join(tmpdir(), "stella-release-history-"));
  historyRoots.push(root);
  const run = git(root);
  run(["git", "init", "--quiet", "--bare"]);
  let stream = "";
  let mark = 0;
  const expectedTags = histories.map((steps, history) => {
    const major = String(history + 1);
    let patch = 0;
    let lastTag = "";
    let expectedTag = "";
    // The first release is always tagged, so a previous release exists.
    const allSteps: readonly Step[] = [
      { kind: "version", tagged: true },
      ...steps,
    ];
    for (const [index, step] of allSteps.entries()) {
      // Before each commit, the last tag so far is the nearest one before it.
      expectedTag = lastTag;
      mark += 1;
      if (step.kind === "version") {
        patch += 1;
      }
      const [file, content] =
        step.kind === "version"
          ? ["VERSION", `${major}.0.${String(patch)}\n`]
          : ["change.txt", `${String(index)}\n`];
      stream += `commit refs/heads/h${String(history)}\nmark :${String(mark)}\ncommitter ${COMMITTER}\n`;
      stream += fastImportData(`step ${String(index)}`);
      stream += `M 644 inline ${file}\n${fastImportData(content)}\n`;
      if (step.kind === "version" && step.tagged) {
        lastTag = `v${major}.0.${String(patch)}`;
        stream += `reset refs/tags/${lastTag}\nfrom :${String(mark)}\n\n`;
      }
    }
    return expectedTag;
  });
  const imported = Bun.spawnSync(["git", "fast-import", "--quiet"], {
    cwd: root,
    stderr: "pipe",
    stdin: Buffer.from(stream),
    stdout: "pipe",
  });
  if (!imported.success) {
    throw new Error(`git fast-import: ${imported.stderr.toString()}`);
  }
  const bases = run([
    "git",
    "rev-parse",
    ...histories.map((_, history) => `refs/heads/h${String(history)}`),
  ]).split("\n");
  const built: BuiltHistory[] = bases.map((base, history) => ({
    base,
    expectedTag: expectedTags[history] ?? "",
  }));
  return { built, run };
};

const historySteps = fc.array(
  fc.oneof(
    fc.constant<Step>({ kind: "change" }),
    fc.boolean().map<Step>((tagged) => ({ kind: "version", tagged })),
  ),
  { maxLength: 6, minLength: 1 },
);

describe("previous release", () => {
  test("is the nearest tag before the base on a linear history, never v + an untagged VERSION", async () => {
    // The histories are drawn once and built as one batch; each sample then
    // reads the real repository from its own branch.
    const samples = await drawPropertySamples(historySteps, { numRuns: 25 });
    const { built, run } = buildHistories(samples.map(({ value }) => value));
    const tags = new Set(run(["git", "tag", "--list"]).split("\n"));
    for (const [index, { label }] of samples.entries()) {
      const history = built[index];
      if (history === undefined) {
        throw new Error(`history ${String(index)} was not built`);
      }
      const previous = previousRelease(history.base, run);
      expect(previous.tag, label).toBe(history.expectedTag);
      // A tag on the history itself is where the history starts.
      expect(previous.anchor, label).toBe(
        run(["git", "rev-parse", `${history.expectedTag}^{commit}`]),
      );
      const version = run(["git", "show", `${history.base}:VERSION`]);
      if (!tags.has(`v${version}`)) {
        expect(previous.tag, label).not.toBe(`v${version}`);
      }
    }
  });

  test("reads the history of a base whose VERSION was never tagged", () => {
    const {
      built: [history],
      run,
    } = buildHistories([
      [
        { kind: "change" },
        { kind: "version", tagged: false },
        { kind: "change" },
      ],
    ]);
    if (history === undefined) {
      throw new Error("history was not built");
    }
    const ranges: string[] = [];
    const report = assertReleaseQueueHistory({
      baseSha: history.base,
      command: (command) => {
        if (command[0] === "git" && command[1] === "rev-list") {
          ranges.push(command.at(-1) ?? "");
          return "";
        }
        if (command[0] === "git") {
          return run(command);
        }
        return "[]";
      },
      ghRetryScript: "/fake/gh-retry.sh",
      strict: true,
    });
    expect(ranges).toEqual([
      `${run(["git", "rev-parse", "v1.0.1^{commit}"])}..${history.base}`,
    ]);
    expect(report.validated).toBe(true);
  });
});

// Release pull requests are squash-merged: each release tag sits on its
// release branch, which main never contains. Built with ordinary commits:
//
//   main:          m0(1.0.0, v1.0.0) - m1 - m2 - m3 - s1(1.0.1) - m4 - m5
//   release/v1.0.1:                     \ r1(1.0.1, v1.0.1-rc.1, v1.0.1)
//   release/v1.0.2:                                       \ r2(1.0.2, v1.0.2)
//
// s1 is the squash merge of release/v1.0.1; m3 landed while it was proved.
// v1.0.2 is already final while its pull request is still open.
const FIXTURE_GIT_ENV: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && !entry[0].startsWith("GIT_"),
    ),
  ),
  GIT_AUTHOR_NAME: "Release",
  GIT_AUTHOR_EMAIL: "release@example.com",
  GIT_COMMITTER_NAME: "Release",
  GIT_COMMITTER_EMAIL: "release@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const fixtureGit = (cwd: string) => (command: readonly string[]) => {
  const result = Bun.spawnSync([...command], {
    cwd,
    env: FIXTURE_GIT_ENV,
    stderr: "pipe",
    stdout: "pipe",
  });
  if (!result.success) {
    throw new Error(`${command.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
};

const buildSquashMergedReleases = () => {
  const root = mkdtempSync(nodePath.join(tmpdir(), "stella-release-branches-"));
  historyRoots.push(root);
  const run = fixtureGit(root);
  run(["git", "init", "--quiet", "--initial-branch=main"]);
  const commit = (message: string, version?: string) => {
    writeFileSync(
      nodePath.join(root, version === undefined ? "change.txt" : "VERSION"),
      `${version ?? message}\n`,
    );
    run(["git", "add", "--all"]);
    run(["git", "commit", "--quiet", "--no-verify", "-m", message]);
    return run(["git", "rev-parse", "HEAD"]);
  };
  const tag = (name: string) => {
    run(["git", "tag", "--annotate", "--message", name, name]);
  };
  const m0 = commit("chore: release v1.0.0", "1.0.0");
  tag("v1.0.0");
  const m1 = commit("m1");
  const m2 = commit("m2");
  run(["git", "switch", "--quiet", "--create", "release/v1.0.1"]);
  const r1 = commit("chore: release v1.0.1", "1.0.1");
  tag("v1.0.1-rc.1");
  tag("v1.0.1");
  run(["git", "switch", "--quiet", "main"]);
  const m3 = commit("m3");
  const s1 = commit("chore: release v1.0.1 (#1)", "1.0.1");
  const m4 = commit("m4");
  run(["git", "switch", "--quiet", "--create", "release/v1.0.2"]);
  const r2 = commit("chore: release v1.0.2", "1.0.2");
  tag("v1.0.2");
  run(["git", "switch", "--quiet", "main"]);
  const m5 = commit("m5");
  return { root, run, m0, m1, m2, m3, s1, m4, r1, r2, m5 };
};

describe("previous release of squash-merged release branches", () => {
  test("starts main's history where the previous release last took main", () => {
    const { run, m2, m3, m4, m5 } = buildSquashMergedReleases();
    // No recent tag is reachable from main: describe falls back to v1.0.0.
    expect(
      run(["git", "describe", "--tags", "--abbrev=0", "--match", "v*", m5]),
    ).toBe("v1.0.0");

    // v1.0.2 is final but main has not merged it, so v1.0.1 is previous.
    expect(previousRelease(m5, run)).toEqual({ tag: "v1.0.1", anchor: m2 });
    expect(previousRelease(m4, run)).toEqual({ tag: "v1.0.1", anchor: m2 });
    // m3 landed while v1.0.1 was proved: it is after the anchor, so the
    // history (m2..m5) holds it although main merged it before s1.
    expect(run(["git", "rev-parse", `${m3}^`])).toBe(m2);
  });

  test("on a release pull request head, is the release before the one it carries", () => {
    const { run, m2, r2 } = buildSquashMergedReleases();
    // r2 carries v1.0.2's final tag; a tag on the base never counts.
    expect(previousRelease(r2, run)).toEqual({ tag: "v1.0.1", anchor: m2 });
  });

  test("keeps tags that main contains", () => {
    const { run, m0, m2 } = buildSquashMergedReleases();
    expect(previousRelease(m2, run)).toEqual({ tag: "v1.0.0", anchor: m0 });
  });

  test("names no previous release for the first release", () => {
    const { root, run, m0 } = buildSquashMergedReleases();
    expect(() => previousRelease(m0, run)).toThrow(
      new ReleaseQueueHistoryError(
        `No previous release for ${m0}: no final tag at or below VERSION 1.0.0 other than one on the base`,
      ),
    );
    // The receipt gate reads the same answer through the CLI.
    const errors: string[] = [];
    expect(
      runPreviousReleaseCli(
        ["--previous-release", "--base", m0, "--repo-dir", root],
        () => {
          throw new Error("no output expected");
        },
        (message) => {
          errors.push(message);
        },
        fixtureGit,
      ),
    ).toBe(1);
    expect(errors.join("\n")).toContain("No previous release");
  });

  test("the CLI prints the anchor for shell gates and rejects history options", () => {
    const { root, m2, m5 } = buildSquashMergedReleases();
    const output: string[] = [];
    expect(
      runPreviousReleaseCli(
        ["--previous-release", "--base", m5, "--repo-dir", root],
        (message) => {
          output.push(message);
        },
        (message) => {
          throw new Error(message);
        },
        fixtureGit,
      ),
    ).toBe(0);
    expect(output).toEqual([m2]);
    for (const args of [
      ["--previous-release", "--base", m5, "--require"],
      ["--previous-release", "--base", m5, "--from", m2],
      ["--previous-release", "--previous-release", "--base", m5],
    ]) {
      const errors: string[] = [];
      expect(
        runPreviousReleaseCli(
          args,
          () => {},
          (message) => {
            errors.push(message);
          },
          fixtureGit,
        ),
        args.join(" "),
      ).toBe(1);
      expect(errors, args.join(" ")).toEqual([
        "Usage: check-release-queue-history.ts --previous-release --base <sha> [--repo-dir <path>]",
      ]);
    }
  });

  test("checks main's history from that anchor", () => {
    const { run, m2, m5 } = buildSquashMergedReleases();
    const ranges: string[] = [];
    assertReleaseQueueHistory({
      baseSha: m5,
      command: (command) => {
        if (command[0] === "git" && command[1] === "rev-list") {
          ranges.push(command.at(-1) ?? "");
          return "";
        }
        return command[0] === "git" ? run(command) : "[]";
      },
      ghRetryScript: "/fake/gh-retry.sh",
      strict: true,
    });
    expect(ranges).toEqual([`${m2}..${m5}`]);
  });
});

// Every checked-in reader of the VERSION file, with why an untagged VERSION
// (a version commit superseded by the next one) cannot mislead it. A new
// reader fails here until it is classified; one that needs the previous
// release takes it from previousRelease.
const VERSION_READERS: Record<string, string> = {
  ".github/ci-checks/ci-checks-rest.yml":
    "VERSION changed against the base; the previous release comes from previousRelease",
  ".github/workflows/ci.yml":
    "VERSION changed in the commit, and the image build label",
  ".github/workflows/publish-npm.yml":
    "VERSION equals the release tag being published",
  ".github/workflows/release.yml":
    "VERSION equals the stable portion of the RC or final tag",
  ".github/workflows/release-tag.yml":
    "VERSION names the final tag of the exact finalized SHA; never the previous release",
  "scripts/check-cli-release-coupling.ts":
    "VERSION changed against the merge base; compared with npm, not with tags",
  "scripts/check-npm-publish-lag.ts":
    "VERSION bounds the newest strictly lower final tag across all release branches",
  "scripts/check-railway-template-shape.ts": "watch pattern",
  "scripts/check-release-queue-history.ts":
    "VERSION at the base bounds the previous final tag; an untagged VERSION names no release",
  "scripts/check-release-candidate.sh":
    "the pending version commit; its tag is the one to create",
  "scripts/check-release-changelog.sh":
    "VERSION changed against the base; names the new changelog file",
  "scripts/ci-package-scope.ts": "changed-path scope",
  "scripts/ci-plan-scope.ts": "changed-path scope",
  "scripts/ci-root-check-inputs.json": "changed-path scope",
  "scripts/finalize-release.sh":
    "VERSION names the final tag after exact-SHA RC proof; never the previous release",
  "scripts/land-release-pr.sh":
    "VERSION at the finalized SHA names the final tag and release branch to land",
  "scripts/prepare-maintenance-release.ts":
    "new version derives from the newest final tag; VERSION identifies untagged notes to fold",
  "scripts/rehearse-migration-upgrade.sh":
    "checkout image build label; base release comes from the committed production promotion record",
  "scripts/verify-release-candidate-tree.mjs":
    "VERSION changed against the release merge base and is a supported stable version",
  "scripts/verify-release-tree-proof.sh": "VERSION modified in the PR",
};
const NOT_VERSION_READERS = new Set([
  "scripts/check-parser-versions.ts",
  "scripts/desktop-release-step.ts",
  "scripts/env-catalog.ts",
]);
const VERSION_FILE_READ =
  /:VERSION\b|<\s*VERSION\b|"VERSION"|-- VERSION\b|cat VERSION\b|-f VERSION\b|\/VERSION"/u;

describe("VERSION reader census", () => {
  test("classifies every reader of the VERSION file", () => {
    const files = trackedPaths(REPOSITORY_ROOT, {
      pathspecs: ["scripts", ".github"],
    }).filter((file) => !/\.(?:test|fixture)\.|\/fixtures?\//u.test(file));
    const readers = files
      .filter((file) => !NOT_VERSION_READERS.has(file))
      .filter((file) =>
        VERSION_FILE_READ.test(
          readFileSync(nodePath.join(REPOSITORY_ROOT, file), "utf-8"),
        ),
      )
      .toSorted();
    expect(readers).toEqual(Object.keys(VERSION_READERS).toSorted());
  });
});
