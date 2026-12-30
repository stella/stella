import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import { FULL_TEST_JOB_SHARDS } from "./api-test-shard-plan";
import { digestFile, type FailureRecord } from "./ci-failure-digest";
import {
  FLAKE_REPORT_EVIDENCE,
  HISTORY_WINDOW_DAYS,
  quarantineArtifactName,
} from "./flaky-test-evidence";
import {
  buildHistory,
  collectEvidence,
  type Evidence,
  fetchLatestHistory,
  findFlakyChecks,
  type Gh,
  GhCommandError,
  HISTORY_ARTIFACT,
  HISTORY_FILE,
  jobFamily,
  jobSummary,
  MAX_UNREAD_READS,
  type Observation,
  PROPOSAL_THRESHOLD,
  proposalBody,
  PROPOSED_QUARANTINE_DAYS,
  proposeQuarantine,
  quarantineCandidates,
  resolveOwners,
  resolveTestFile,
} from "./flaky-test-history";
import {
  DAY_MS,
  parseRegistry,
  type QuarantineEntry,
  type Registry,
  serializeRegistry,
  testId,
} from "./flaky-test-quarantine";
import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const NOW = new Date("2026-10-17T12:00:00.000Z");
const FILE = "apps/web/src/widget.test.ts";
const ID = `${FILE}::widget > renders`;
const files = new Set([FILE, "packages/kit/src/other.test.ts"]);
const exists = (file: string): boolean => files.has(file);
const sha = (index: number): string => index.toString(16).padStart(40, "0");
const at = (daysAgo: number): string =>
  new Date(NOW.getTime() - daysAgo * DAY_MS).toISOString();
const empty: Registry = { entries: [] };

const entry = (overrides: Partial<QuarantineEntry> = {}): QuarantineEntry => ({
  id: ID,
  owner: "octocat",
  reason: "Fails intermittently.",
  created: "2026-10-10",
  expires: "2026-10-24",
  ...overrides,
});

const evidence = (overrides: Partial<Evidence> = {}): Evidence => ({
  runs: [],
  digests: [],
  flakeReports: [],
  quarantineReports: [],
  ...overrides,
});

const retryPass = (commit: number, daysAgo = 1): Observation => ({
  kind: "retry-pass",
  at: at(daysAgo),
  headSha: sha(commit),
  url: `https://github.com/stella/stella/actions/runs/${commit}`,
});

describe("test identity resolution", () => {
  test("maps a package scope and its file header to the repository path", () => {
    expect(
      resolveTestFile(
        { scope: "@stll/web", file: "src/widget.test.ts", name: "x" },
        exists,
      ),
    ).toBe(FILE);
    expect(
      resolveTestFile(
        { scope: "@stll/web", file: "./src/widget.test.ts", name: "x" },
        exists,
      ),
    ).toBe(FILE);
  });

  test("refuses unknown scopes, missing files and escaping headers", () => {
    for (const failed of [
      { scope: "web", file: "src/widget.test.ts", name: "x" },
      { scope: "@stll/web", file: "src/gone.test.ts", name: "x" },
      { scope: "@stll/web", file: "../web/src/widget.test.ts", name: "x" },
      { scope: "@stll/web", file: `/abs/${FILE}`, name: "x" },
    ]) {
      expect(resolveTestFile(failed, exists)).toBeUndefined();
    }
  });
});

describe("flake evidence", () => {
  const failure = {
    headSha: sha(1),
    createdAt: at(2),
    url: "https://github.com/stella/stella/actions/runs/1",
    tests: [
      {
        scope: "@stll/web",
        file: "src/widget.test.ts",
        name: "widget > renders",
        job: "ci-tests (rest-web)",
        step: "Test web",
      },
    ],
    checks: [{ job: "ci-tests (rest-web)", step: "Test web" }],
  } satisfies Evidence["digests"][number];

  test("a same-head success that skipped the test step is not a retry flake", () => {
    const tests = buildHistory({
      evidence: evidence({
        digests: [failure],
        runs: [
          {
            headSha: sha(1),
            conclusion: "success",
            startedAt: at(1.9),
            successfulChecks: [
              { job: "ci-tests (rest-web)", step: "Checkout" },
            ],
          },
        ],
      }),
      exists,
    });
    expect(tests[ID]).toBeUndefined();
  });

  test("a same-head success that ran and passed the test step is a retry flake", () => {
    const tests = buildHistory({
      evidence: evidence({
        digests: [failure],
        runs: [
          {
            headSha: sha(1),
            conclusion: "success",
            startedAt: at(1.9),
            successfulChecks: [{ job: "ci-tests (api)", step: "Test web" }],
          },
        ],
      }),
      exists,
    });
    expect(tests[ID]).toEqual([
      {
        kind: "retry-pass",
        at: failure.createdAt,
        headSha: sha(1),
        url: failure.url,
      },
    ]);
  });

  test("a failure without a later success on the same commit is not flake evidence", () => {
    for (const runs of [
      [{ headSha: sha(1), conclusion: "failure", startedAt: at(1) }],
      [{ headSha: sha(1), conclusion: "success", startedAt: at(3) }],
      [{ headSha: sha(2), conclusion: "success", startedAt: at(1) }],
    ]) {
      expect(
        buildHistory({
          evidence: evidence({ digests: [failure], runs }),
          exists,
        }),
      ).toEqual({});
    }
  });

  test("repeats that failed some trials are flakes; failing every trial is not", () => {
    const report = {
      headSha: sha(3),
      createdAt: at(1),
      url: "https://github.com/stella/stella/actions/runs/3",
      results: [
        {
          file: FILE,
          runs: 20,
          failedTests: { "widget > renders": 2, "widget > broken": 20 },
        },
      ],
    };
    const tests = buildHistory({
      evidence: evidence({ flakeReports: [report] }),
      exists,
    });
    expect(Object.keys(tests)).toEqual([ID]);
    expect(tests[ID]?.at(0)).toMatchObject({
      kind: "repeat-flake",
      failures: 2,
      runs: 20,
    });
  });

  test("quarantine reports become dated outcomes, newest first", () => {
    const source = (days: number) => ({
      headSha: sha(days),
      createdAt: at(days),
      url: `https://github.com/stella/stella/actions/runs/${days}`,
    });
    const tests = buildHistory({
      evidence: evidence({
        quarantineReports: [
          {
            ...source(3),
            records: [{ type: "passed", id: ID, durationMs: 4 }],
          },
          {
            ...source(1),
            records: [
              { type: "loaded", file: FILE },
              { type: "registered", id: ID },
              {
                type: "failed",
                id: ID,
                durationMs: 9,
                message: "timed out after 50ms",
              },
            ],
          },
        ],
      }),
      exists,
    });
    expect(tests[ID]?.map(({ kind }) => kind)).toEqual([
      "quarantined-fail",
      "quarantined-pass",
    ]);
  });

  test("normalises reusable-workflow and shard job names to one family", () => {
    expect(jobFamily("suites / ci-tests (api-2)")).toBe("ci-tests");
    expect(jobFamily("ci-tests (api-1)")).toBe("ci-tests");
  });

  test("a test is proposed only from commits it failed and later passed on", async () => {
    const commit = fc.integer({ min: 1, max: 9 });
    await assertProperty(
      "a test is proposed only from commits it failed and later passed on",
      fc.property(
        fc.uniqueArray(commit),
        // Commits that passed, before (3 days ago) or after the failure (1).
        fc.uniqueArray(fc.tuple(commit, fc.constantFrom(1, 3)), {
          selector: ([index]) => index,
        }),
        (failed, passed) => {
          const candidates = quarantineCandidates({
            tests: buildHistory({
              evidence: evidence({
                digests: failed.map((index) => ({
                  ...failure,
                  headSha: sha(index),
                })),
                runs: passed.map(([index, daysAgo]) => ({
                  headSha: sha(index),
                  conclusion: "success",
                  startedAt: at(daysAgo),
                  successfulChecks: failure.checks,
                })),
              }),
              exists,
            }),
            registry: empty,
            now: NOW,
            exists,
          });
          const both = failed
            .filter((index) =>
              passed.some(
                ([other, daysAgo]) => other === index && daysAgo === 1,
              ),
            )
            .map(sha);
          expect(candidates.map(({ commits }) => commits.toSorted())).toEqual(
            both.length < PROPOSAL_THRESHOLD ? [] : [both.toSorted()],
          );
        },
      ),
    );
  });
});

describe("quarantine proposals", () => {
  test(`propose after ${PROPOSAL_THRESHOLD} distinct commits within ${HISTORY_WINDOW_DAYS} days`, () => {
    const below = Array.from({ length: PROPOSAL_THRESHOLD - 1 }, (_, index) =>
      retryPass(index),
    );
    // A second failure on an already-counted commit adds nothing.
    const repeated = [...below, retryPass(0, 2)];
    const stale = [...below, retryPass(99, HISTORY_WINDOW_DAYS + 1)];
    const enough = [...below, retryPass(PROPOSAL_THRESHOLD)];
    const candidates = (observations: Observation[]) =>
      quarantineCandidates({
        tests: { [ID]: observations },
        registry: empty,
        now: NOW,
        exists,
      });
    expect(candidates(below)).toEqual([]);
    expect(candidates(repeated)).toEqual([]);
    expect(candidates(stale)).toEqual([]);
    expect(
      candidates(enough).map(({ id, commits }) => [id, commits.length]),
    ).toEqual([[ID, PROPOSAL_THRESHOLD]]);
  });

  test("quarantined, deleted and quarantine-only tests are never proposed", () => {
    const enough = Array.from({ length: PROPOSAL_THRESHOLD }, (_, index) =>
      retryPass(index),
    );
    expect(
      quarantineCandidates({
        tests: { [ID]: enough },
        registry: { entries: [entry()] },
        now: NOW,
        exists,
      }),
    ).toEqual([]);
    expect(
      quarantineCandidates({
        tests: { "apps/web/src/gone.test.ts::x": enough },
        registry: empty,
        now: NOW,
        exists,
      }),
    ).toEqual([]);
    const quarantinedFailures = enough.map((observation): Observation => ({
      ...observation,
      kind: "quarantined-fail",
      message: "x",
    }));
    expect(
      quarantineCandidates({
        tests: { [ID]: quarantinedFailures },
        registry: empty,
        now: NOW,
        exists,
      }),
    ).toEqual([]);
  });

  test("proposed entries are valid, owned and expire after the proposal window", () => {
    const enough = Array.from({ length: PROPOSAL_THRESHOLD }, (_, index) =>
      retryPass(index),
    );
    const other = "packages/kit/src/other.test.ts::other";
    const candidates = quarantineCandidates({
      tests: { [ID]: enough, [other]: enough },
      registry: empty,
      now: NOW,
      exists,
    });
    const proposal = proposeQuarantine({
      registry: { entries: [entry({ id: "apps/web/src/a.test.ts::kept" })] },
      candidates,
      owners: new Map([[FILE, "octocat"]]),
      now: NOW,
    });
    expect(proposal.added.map(({ id }) => id)).toEqual([ID]);
    expect(proposal.unowned.map(({ id }) => id)).toEqual([other]);
    expect(proposal.added.at(0)).toMatchObject({
      owner: "octocat",
      created: "2026-10-17",
      expires: new Date(NOW.getTime() + PROPOSED_QUARANTINE_DAYS * DAY_MS)
        .toISOString()
        .slice(0, 10),
    });
    expect(parseRegistry(proposal.registry)).toMatchObject({ status: "valid" });
  });
});

describe("job summary", () => {
  test("a quarantined failure annotates without failing and shows its history", () => {
    const summary = jobSummary({
      registry: { entries: [entry()] },
      records: [
        { type: "loaded", file: FILE },
        { type: "registered", id: ID },
        {
          type: "failed",
          id: ID,
          durationMs: 3,
          message: "expected 1 to be 2",
        },
      ],
      history: {
        generatedAt: NOW.toISOString(),
        tests: { [ID]: [retryPass(1)] },
        flakyChecks: [],
      },
      now: NOW,
    });
    expect(summary.annotations).toHaveLength(1);
    expect(summary.annotations.at(0)).toStartWith(`::warning file=${FILE},`);
    expect(summary.annotations.at(0)).toContain("does not fail this run");
    expect(summary.markdown).toContain("failed: expected 1 to be 2");
    expect(summary.markdown).toContain("1 flaky commits");
    expect(summary.markdown).toContain("failed, then passed on retry");
  });

  test("an entry that matched no test in a file that ran is flagged stale", () => {
    const summary = jobSummary({
      registry: { entries: [entry()] },
      records: [{ type: "loaded", file: FILE }],
      history: undefined,
      now: NOW,
    });
    expect(summary.annotations.at(0)).toContain("Stale flaky-test quarantine");
    expect(summary.markdown).toContain("matched no test");
    expect(summary.markdown).toContain("History unavailable.");
  });

  test("expired entries are marked but still recorded, and unloaded files are omitted", () => {
    const expired = jobSummary({
      registry: {
        entries: [entry({ created: "2026-10-01", expires: "2026-10-16" })],
      },
      records: [
        { type: "loaded", file: FILE },
        { type: "registered", id: ID },
        { type: "passed", id: ID, durationMs: 1 },
      ],
      history: undefined,
      now: NOW,
    });
    expect(expired.markdown).toContain("2026-10-16 (expired)");
    expect(expired.annotations).toEqual([]);
    expect(
      jobSummary({
        registry: { entries: [entry()] },
        records: [],
        history: undefined,
        now: NOW,
      }),
    ).toEqual({ markdown: "", annotations: [] });
  });
});

describe("evidence collection", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const artifacts = (
    runIds: readonly number[],
    dates: (id: number) => { created_at: string; expires_at: string } = () => ({
      created_at: at(2),
      expires_at: at(-5),
    }),
  ) =>
    JSON.stringify([
      {
        total_count: runIds.length,
        artifacts: runIds.map((id) => ({
          expired: false,
          ...dates(id),
          workflow_run: { id, head_sha: sha(id) },
        })),
      },
    ]);

  test("downloads only digests whose commit later passed and skips unreadable ones", async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), "flaky-history-"));
    roots.push(workdir);
    const downloads: string[] = [];
    const digest: FailureRecord[] = [
      {
        job: "ci-tests (rest-web)",
        step: "Test web",
        kind: "test",
        url: "",
        lines: [],
        tests: [
          {
            scope: "@stll/web",
            file: "src/widget.test.ts",
            name: "widget > renders",
          },
        ],
      },
    ];
    const gh: Gh = async (args) => {
      const [command, ...rest] = args;
      if (command === "run") {
        const name = rest.at(rest.indexOf("--name") + 1) ?? "";
        const dir = rest.at(rest.indexOf("--dir") + 1) ?? "";
        downloads.push(`${rest.at(1) ?? ""}:${name}`);
        mkdirSync(dir, { recursive: true });
        // Run 2 predates structured test identities.
        writeFileSync(
          path.join(dir, "ci-failures.json"),
          JSON.stringify(
            rest.at(1) === "1"
              ? digestFile(digest, { GITHUB_RUN_ID: "1" })
              : { version: 1, failures: [{ job: "x" }] },
          ),
        );
        return Result.ok("");
      }
      const url = rest.at(-1) ?? "";
      if (
        url.includes("/workflows/ci.yml/runs") &&
        url.includes("created=2026-10-15")
      ) {
        return Result.ok(
          JSON.stringify([
            {
              total_count: 3,
              workflow_runs: [
                {
                  id: 1,
                  head_sha: sha(1),
                  conclusion: "success",
                  head_repository: { full_name: "stella/stella" },
                  run_started_at: at(1),
                },
                {
                  id: 2,
                  head_sha: sha(2),
                  conclusion: "success",
                  head_repository: { full_name: "stella/stella" },
                  run_started_at: at(1),
                },
                {
                  id: 3,
                  head_sha: sha(3),
                  conclusion: "failure",
                  head_repository: { full_name: "stella/stella" },
                  run_started_at: at(1),
                },
              ],
            },
          ]),
        );
      }
      if (url.includes("/workflows/")) {
        return Result.ok(
          JSON.stringify([{ total_count: 0, workflow_runs: [] }]),
        );
      }
      if (url.includes("/actions/runs/1/jobs?")) {
        return Result.ok(
          JSON.stringify([
            {
              jobs: [
                {
                  name: "ci-tests (rest-web)",
                  steps: [{ name: "Test web", conclusion: "success" }],
                },
              ],
            },
          ]),
        );
      }
      if (url.includes("/actions/runs/2/jobs?")) {
        return Result.ok(JSON.stringify([{ jobs: [] }]));
      }
      return Result.ok(
        url.includes("name=ci-failures") ? artifacts([1, 2, 3]) : artifacts([]),
      );
    };
    const collected = await collectEvidence({
      gh,
      repository: "stella/stella",
      now: NOW,
      workdir,
    });
    expect(collected.isOk()).toBe(true);
    if (!collected.isOk()) {
      return;
    }
    expect(downloads).toEqual([
      "1:ci-failures",
      "2:ci-failures",
      "3:ci-failures",
    ]);
    expect(collected.value.skipped).toBe(2);
    expect(
      buildHistory({ evidence: collected.value.evidence, exists })[ID],
    ).toHaveLength(1);
  });

  test("uploads cover the full history window without admitting older or expiring evidence", async () => {
    const workflow = Bun.YAML.parse(
      await Bun.file(
        path.join(import.meta.dir, "../.github/workflows/ci.yml"),
      ).text(),
    );
    const retention = (
      [
        ["ci-result", "Upload failure digest"],
        ["ci-tests", "Upload quarantined test outcomes"],
      ] as const
    ).map(([job, name]) => {
      const inputs = workflowStepByName(workflowJobSteps(workflow, job), name)[
        "with"
      ];
      return v.parse(v.object({ "retention-days": v.number() }), inputs)[
        "retention-days"
      ];
    });
    const first = NOW.getTime() - HISTORY_WINDOW_DAYS * DAY_MS;
    const createdAt = (id: number) =>
      new Date(id === 3 ? first - 1000 : first).toISOString();
    const retentionMs = Math.min(...retention) * DAY_MS;
    const workdir = mkdtempSync(path.join(tmpdir(), "flaky-history-"));
    roots.push(workdir);
    const downloads: string[] = [];
    const gh: Gh = async (args) => {
      const [command, ...rest] = args;
      if (command === "run") {
        downloads.push(rest.at(1) ?? "");
        return Result.ok("");
      }
      const url = rest.at(-1) ?? "";
      if (
        url.includes("/workflows/ci.yml/runs") &&
        url.includes(`created=${at(HISTORY_WINDOW_DAYS).slice(0, 10)}`)
      ) {
        return Result.ok(
          JSON.stringify([
            {
              total_count: 3,
              workflow_runs: [1, 2, 3].map((id) => ({
                id,
                head_sha: sha(id),
                conclusion: "failure",
                head_repository: { full_name: "stella/stella" },
                run_started_at: createdAt(id),
              })),
            },
          ]),
        );
      }
      if (url.includes("/workflows/") || url.includes("/jobs?")) {
        return Result.ok(
          JSON.stringify(
            url.includes("/jobs?")
              ? [{ jobs: [] }]
              : [{ total_count: 0, workflow_runs: [] }],
          ),
        );
      }
      return Result.ok(
        url.includes("name=ci-failures")
          ? artifacts([1, 2, 3], (id) => ({
              created_at: createdAt(id),
              expires_at: new Date(
                id === 2
                  ? NOW.getTime() + 60 * 1000
                  : Date.parse(createdAt(id)) + retentionMs,
              ).toISOString(),
            }))
          : artifacts([]),
      );
    };
    const collected = await collectEvidence({
      gh,
      repository: "stella/stella",
      now: NOW,
      workdir,
    });
    expect(collected.isOk()).toBe(true);
    expect(downloads).toEqual(["1"]);
  });

  test.each([...FLAKE_REPORT_EVIDENCE.workflows])(
    "a report of %s is read by its judged runs, and without them by all its runs",
    async (workflow) => {
      const workdir = mkdtempSync(path.join(tmpdir(), "flaky-history-"));
      roots.push(workdir);
      const result = { file: "scripts/a.test.ts", runs: 5 };
      const gh: Gh = async (args) => {
        const dir = args.at(args.indexOf("--dir") + 1) ?? "";
        if (args.at(0) === "run") {
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            path.join(dir, "flake-gate-report.json"),
            JSON.stringify({
              results: [
                { ...result, judgedRuns: 4, failedTests: { always: 4 } },
                { ...result, failedTests: { sometimes: 4 } },
              ],
            }),
          );
          return Result.ok("");
        }
        const url = args.at(-1) ?? "";
        if (url.includes("name=flake-gate-report")) {
          return Result.ok(artifacts([1]));
        }
        if (
          url.includes(`/workflows/${workflow}/runs`) &&
          url.includes("created=2026-10-15")
        ) {
          const run = {
            id: 1,
            head_sha: sha(1),
            conclusion: "success",
            head_repository: { full_name: "stella/stella" },
            run_started_at: at(1),
          };
          return Result.ok(
            JSON.stringify([{ total_count: 1, workflow_runs: [run] }]),
          );
        }
        return Result.ok(
          url.includes("/runs?")
            ? JSON.stringify([{ total_count: 0, workflow_runs: [] }])
            : artifacts([]),
        );
      };
      const collected = (
        await collectEvidence({
          gh,
          repository: "stella/stella",
          now: NOW,
          workdir,
        })
      ).unwrap();
      expect(
        collected.evidence.flakeReports.flatMap(({ results }) => results),
      ).toEqual([
        { ...result, runs: 4, failedTests: { always: 4 } },
        { ...result, failedTests: { sometimes: 4 } },
      ]);
      // Failing in every judged run is no flake.
      expect(
        Object.keys(
          buildHistory({ evidence: collected.evidence, exists: () => true }),
        ),
      ).toEqual([testId({ file: result.file, name: "sometimes" })]);
    },
  );

  test("a week of digests downloads eight at a time and keeps the listing's order", async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), "flaky-history-"));
    roots.push(workdir);
    const runIds = Array.from({ length: 20 }, (_, index) => index + 1);
    let inFlight = 0;
    let mostInFlight = 0;
    let started = 0;
    // Downloads wait until the pool is full (or the last one started), then
    // finish newest first, so an order taken from completion would show.
    const held: (() => void)[] = [];
    const gh: Gh = async (args) => {
      const [command, ...rest] = args;
      if (command === "run") {
        inFlight += 1;
        started += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        const runId = Number(rest.at(1));
        const gate = Promise.withResolvers<undefined>();
        held.push(() => {
          gate.resolve(undefined);
        });
        if (held.length === 8 || started === runIds.length) {
          for (const release of held.splice(0).toReversed()) {
            release();
          }
        }
        await gate.promise;
        const dir = rest.at(rest.indexOf("--dir") + 1) ?? "";
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, "ci-failures.json"),
          JSON.stringify(digestFile([], { GITHUB_RUN_ID: String(runId) })),
        );
        inFlight -= 1;
        return Result.ok("");
      }
      const url = rest.at(-1) ?? "";
      if (
        url.includes("/workflows/ci.yml/runs") &&
        url.includes("created=2026-10-15")
      ) {
        return Result.ok(
          JSON.stringify([
            {
              total_count: runIds.length,
              workflow_runs: runIds.map((id) => ({
                id,
                head_sha: sha(id),
                conclusion: "failure",
                head_repository: { full_name: "stella/stella" },
                run_started_at: at(1),
              })),
            },
          ]),
        );
      }
      if (url.includes("/workflows/")) {
        return Result.ok(
          JSON.stringify([{ total_count: 0, workflow_runs: [] }]),
        );
      }
      return Result.ok(
        url.includes("name=ci-failures") ? artifacts(runIds) : artifacts([]),
      );
    };

    const collected = await collectEvidence({
      gh,
      repository: "stella/stella",
      now: NOW,
      workdir,
    });

    expect(collected.isOk()).toBe(true);
    expect(mostInFlight).toBe(8);
    expect(
      collected.isOk()
        ? collected.value.evidence.digests.map(({ runId }) => runId)
        : [],
    ).toEqual(runIds);
    expect(collected.isOk() ? collected.value.skipped : -1).toBe(0);
  });

  /**
   * A scan of runs that each failed a test and passed it on a re-run. `fails`
   * says whether a read (`digest:1`, `jobs:1`, `quarantine:1`) fails on its
   * nth try.
   */
  const scanWithFailures = async (
    runIds: readonly number[],
    fails: (read: string, attempt: number) => boolean,
  ) => {
    const workdir = mkdtempSync(path.join(tmpdir(), "flaky-history-"));
    roots.push(workdir);
    const reads: string[] = [];
    const answer = (
      read: string,
      respond: () => string,
    ): Result<string, GhCommandError> => {
      reads.push(read);
      return fails(read, reads.filter((other) => other === read).length)
        ? Result.err(new GhCommandError({ message: "HTTP 502" }))
        : Result.ok(respond());
    };
    const digest: FailureRecord[] = [
      {
        job: "ci-tests (rest-web)",
        step: "Test web",
        kind: "test",
        url: "",
        lines: [],
        tests: [
          {
            scope: "@stll/web",
            file: "src/widget.test.ts",
            name: "widget > renders",
          },
        ],
      },
    ];
    const quarantineArtifact = quarantineArtifactName(
      FULL_TEST_JOB_SHARDS.at(0) ?? panic("no test shards"),
    );
    const gh: Gh = async (args) => {
      const [command, ...rest] = args;
      if (command === "run") {
        const runId = rest.at(1) ?? "";
        const name = rest.at(rest.indexOf("--name") + 1) ?? "";
        const dir = rest.at(rest.indexOf("--dir") + 1) ?? "";
        const isDigest = name === "ci-failures";
        return answer(`${isDigest ? "digest" : "quarantine"}:${runId}`, () => {
          mkdirSync(dir, { recursive: true });
          if (isDigest) {
            writeFileSync(
              path.join(dir, "ci-failures.json"),
              JSON.stringify(digestFile(digest, { GITHUB_RUN_ID: runId })),
            );
          }
          return "";
        });
      }
      const url = rest.at(-1) ?? "";
      if (
        url.includes("/workflows/ci.yml/runs") &&
        url.includes("created=2026-10-15")
      ) {
        return Result.ok(
          JSON.stringify([
            {
              total_count: runIds.length,
              workflow_runs: runIds.map((id) => ({
                id,
                head_sha: sha(id),
                conclusion: "success",
                head_repository: { full_name: "stella/stella" },
                run_started_at: at(1),
              })),
            },
          ]),
        );
      }
      if (url.includes("/workflows/")) {
        return Result.ok(
          JSON.stringify([{ total_count: 0, workflow_runs: [] }]),
        );
      }
      const jobsOf = /\/actions\/runs\/(\d+)\/jobs/u.exec(url)?.at(1);
      if (jobsOf !== undefined) {
        return answer(`jobs:${jobsOf}`, () =>
          JSON.stringify([
            {
              jobs: [
                {
                  name: "ci-tests (rest-web)",
                  steps: [{ name: "Test web", conclusion: "success" }],
                },
              ],
            },
          ]),
        );
      }
      return Result.ok(
        url.includes("name=ci-failures") ||
          url.includes(`name=${quarantineArtifact}&`)
          ? artifacts(runIds)
          : artifacts([]),
      );
    };
    const collected = await collectEvidence({
      gh,
      repository: "stella/stella",
      now: NOW,
      workdir,
    });
    return { collected, reads };
  };

  /** The commits a scan saw fail and then pass. */
  const flakyCommits = (seen: Evidence) =>
    (buildHistory({ evidence: seen, exists })[ID] ?? [])
      .map(({ headSha }) => headSha)
      .toSorted();

  test.each(["digest", "jobs", "quarantine"])(
    "a %s read that fails once is read again and nothing is lost",
    async (kind) => {
      const { collected } = await scanWithFailures(
        [1, 2, 3],
        (read, attempt) => read === `${kind}:2` && attempt === 1,
      );
      const scan = Result.unwrap(collected);
      expect(scan.unread).toEqual([]);
      expect(flakyCommits(scan.evidence)).toEqual([sha(1), sha(2), sha(3)]);
    },
  );

  // Without its quarantine report a green run may hide the test's failure, so
  // every lost read must take the commit out, never count it as passed.
  test.each(["digest", "jobs", "quarantine"])(
    "a %s read that keeps failing costs only its own run",
    async (kind) => {
      const { collected } = await scanWithFailures(
        [1, 2, 3],
        (read) => read === `${kind}:2`,
      );
      const scan = Result.unwrap(collected);
      expect(scan.unread).toHaveLength(1);
      expect(scan.unread.at(0)).toContain("run 2: HTTP 502");
      expect(flakyCommits(scan.evidence)).toEqual([sha(1), sha(3)]);
    },
  );

  test("an outage ends the scan without trying every read", async () => {
    const runIds = Array.from(
      { length: MAX_UNREAD_READS * 5 },
      (_, index) => index + 1,
    );
    const { collected, reads } = await scanWithFailures(runIds, () => true);
    expect(collected.isErr() ? collected.error.message : "").toContain(
      `More than ${MAX_UNREAD_READS} GitHub reads failed`,
    );
    // The reads over the limit, and those in flight beside the last of them.
    expect(reads.length).toBeLessThanOrEqual(MAX_UNREAD_READS + 8);
  });

  test("reads lost in different kinds of evidence share one limit", async () => {
    const runIds = Array.from(
      { length: MAX_UNREAD_READS },
      (_, index) => index + 1,
    );
    const half = MAX_UNREAD_READS / 2;
    const { collected } = await scanWithFailures(runIds, (read) => {
      const [kind, id] = read.split(":");
      return kind === "digest"
        ? Number(id) <= half
        : kind === "quarantine" && Number(id) >= half;
    });
    expect(collected.isErr()).toBe(true);
  });

  test("quarantine reports are listed for every ci-tests matrix job", async () => {
    const listed: string[] = [];
    const gh: Gh = async (args) => {
      const url = args.at(-1) ?? "";
      listed.push(url);
      return Result.ok(
        url.includes("/runs?")
          ? JSON.stringify([{ total_count: 0, workflow_runs: [] }])
          : artifacts([]),
      );
    };
    const collected = await collectEvidence({
      gh,
      repository: "stella/stella",
      now: NOW,
      workdir: tmpdir(),
    });
    expect(collected.isOk()).toBe(true);
    for (const shard of FULL_TEST_JOB_SHARDS) {
      expect(
        listed.some((url) =>
          url.includes(`name=${quarantineArtifactName(shard)}&`),
        ),
      ).toBe(true);
    }
  });

  test("a failed GitHub call is returned, not thrown", async () => {
    const gh: Gh = async () =>
      Result.err(new GhCommandError({ message: "offline" }));
    expect(
      (
        await collectEvidence({
          gh,
          repository: "stella/stella",
          now: NOW,
          workdir: tmpdir(),
        })
      ).isErr(),
    ).toBe(true);
  });

  test("refuses a truncated per-day workflow run listing", async () => {
    const gh: Gh = async (args) => {
      const url = args.at(-1) ?? "";
      if (url.includes("/runs?")) {
        return Result.ok(
          JSON.stringify([{ total_count: 2, workflow_runs: [] }]),
        );
      }
      return Result.ok(artifacts([]));
    };
    const collected = await collectEvidence({
      gh,
      repository: "stella/stella",
      now: NOW,
      workdir: tmpdir(),
    });
    expect(collected.isErr()).toBe(true);
    if (collected.isErr()) {
      expect(collected.error.message).toContain(
        "Incomplete workflow run listing for ci.yml on 2026-10-10",
      );
    }
  });

  test("lists only runs created before the scan started", async () => {
    const ends: string[] = [];
    const gh: Gh = async (args) => {
      const url = args.at(-1) ?? "";
      const end = /created=[^&]*\.\.([^&]+)/u.exec(url)?.[1];
      if (end === undefined) {
        return Result.ok(artifacts([]));
      }
      ends.push(end);
      // A run that starts while the pages of a still open window are read
      // moves the last run of one page to the next.
      const isOpen = Date.parse(end) >= NOW.getTime();
      const run = {
        id: 1,
        head_sha: "abc",
        conclusion: "success",
        head_repository: { full_name: "stella/stella" },
        run_started_at: at(1),
      };
      return Result.ok(
        JSON.stringify([
          { total_count: 1, workflow_runs: [run] },
          { total_count: 2, workflow_runs: isOpen ? [run] : [] },
        ]),
      );
    };
    const collected = await collectEvidence({
      gh,
      repository: "stella/stella",
      now: NOW,
      workdir: tmpdir(),
    });
    expect(collected.isOk()).toBe(true);
    expect(ends).toContain("2026-10-17T11:59:00Z");
  });

  test.each([1001, 2, 1000, 1002])(
    "checks the combined count after splitting a capped listing: %s",
    async (combinedCount) => {
      const listed: string[] = [];
      const gh: Gh = async (args) => {
        const url = args.at(-1) ?? "";
        if (url.includes("/workflows/ci.yml/runs?created=2026-10-10")) {
          listed.push(url);
          const isWholeDay = url.includes(
            "created=2026-10-10T00:00:00Z..2026-10-10T23:59:59Z",
          );
          const firstHalf = listed.length === 2;
          const halfCount = firstHalf
            ? Math.ceil(combinedCount / 2)
            : Math.floor(combinedCount / 2);
          const count = isWholeDay ? 1 : halfCount;
          const runs = Array.from({ length: count }, (_, index) => ({
            id: firstHalf
              ? index + 1
              : Math.ceil(combinedCount / 2) + index + 1,
            head_sha: "abc",
            conclusion: "success",
            head_repository: { full_name: "stella/stella" },
            run_started_at: firstHalf
              ? "2026-10-10T08:00:00Z"
              : "2026-10-10T20:00:00Z",
          }));
          return Result.ok(
            JSON.stringify([
              { total_count: isWholeDay ? 1001 : count, workflow_runs: runs },
            ]),
          );
        }
        if (url.includes("/runs?")) {
          return Result.ok(
            JSON.stringify([{ total_count: 0, workflow_runs: [] }]),
          );
        }
        return Result.ok(artifacts([]));
      };
      const collected = await collectEvidence({
        gh,
        repository: "stella/stella",
        now: NOW,
        workdir: tmpdir(),
      });
      expect(collected.isOk()).toBe(combinedCount === 1001);
      if (collected.isErr()) {
        expect(collected.error.message).toContain(
          `GitHub reported 1001, but returned ${combinedCount}`,
        );
      } else {
        expect(collected.value.evidence.runs).toHaveLength(1001);
      }
      expect(listed).toEqual([
        expect.stringContaining(
          "created=2026-10-10T00:00:00Z..2026-10-10T23:59:59Z",
        ),
        expect.stringContaining(
          "created=2026-10-10T00:00:00Z..2026-10-10T11:59:59Z",
        ),
        expect.stringContaining(
          "created=2026-10-10T12:00:00Z..2026-10-10T23:59:59Z",
        ),
      ]);
    },
  );

  const collectWithArtifactPages = async (
    pages: readonly { total_count: number; createdAt: readonly string[] }[],
  ) => {
    const gh: Gh = async (args) => {
      const url = args.at(-1) ?? "";
      if (url.includes("/runs?")) {
        return Result.ok(
          JSON.stringify([{ total_count: 0, workflow_runs: [] }]),
        );
      }
      return Result.ok(
        JSON.stringify(
          pages.map((page) => ({
            total_count: page.total_count,
            artifacts: page.createdAt.map((createdAt) => ({
              expired: false,
              created_at: createdAt,
              expires_at: at(-5),
              workflow_run: null,
            })),
          })),
        ),
      );
    };
    return await collectEvidence({
      gh,
      repository: "stella/stella",
      now: NOW,
      workdir: tmpdir(),
    });
  };

  test("refuses an artifact listing that stops on a full page inside the window", async () => {
    const collected = await collectWithArtifactPages([
      {
        total_count: 250,
        createdAt: Array.from({ length: 100 }, () => at(1)),
      },
    ]);
    expect(collected.isErr()).toBe(true);
    if (collected.isErr()) {
      expect(collected.error.message).toContain(
        "Incomplete artifact listing for ci-failures",
      );
    }
  });

  test("accepts a listing that runs out below GitHub's reported total", async () => {
    const collected = await collectWithArtifactPages([
      {
        total_count: 102,
        createdAt: Array.from({ length: 100 }, () => at(1)),
      },
      { total_count: 102, createdAt: [] },
    ]);
    expect(collected.isOk()).toBe(true);
  });

  test("accepts a full listing that already reaches past the window", async () => {
    const collected = await collectWithArtifactPages([
      {
        total_count: 250,
        createdAt: [
          ...Array.from({ length: 99 }, () => at(1)),
          at(HISTORY_WINDOW_DAYS + 1),
        ],
      },
    ]);
    expect(collected.isOk()).toBe(true);
  });

  const latestHistory = async (
    pages: readonly (readonly { id: number; head: number; expired?: true }[])[],
  ) => {
    const workdir = mkdtempSync(path.join(tmpdir(), "flaky-history-"));
    roots.push(workdir);
    const history = {
      generatedAt: NOW.toISOString(),
      tests: { [ID]: [retryPass(1)] },
      flakyChecks: [],
    };
    const downloads: string[] = [];
    let listings = 0;
    const gh: Gh = async (args) => {
      if (args.at(0) === "run") {
        const dir = args.at(args.indexOf("--dir") + 1) ?? "";
        downloads.push(args.at(2) ?? "");
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, HISTORY_FILE), JSON.stringify(history));
        return Result.ok("");
      }
      const query = new URL(args.at(-1) ?? "", "https://api.github.com/")
        .searchParams;
      expect(query.get("name")).toBe(HISTORY_ARTIFACT);
      listings += 1;
      return Result.ok(
        JSON.stringify({
          artifacts: (pages.at(Number(query.get("page")) - 1) ?? []).map(
            ({ id, head, expired = false }) => ({
              expired,
              workflow_run: { id, repository_id: 1, head_repository_id: head },
            }),
          ),
        }),
      );
    };
    const fetched = (
      await fetchLatestHistory({ gh, repository: "stella/stella", workdir })
    ).unwrap();
    return { downloads, isRead: Bun.deepEquals(fetched, history), listings };
  };
  const otherPage = Array.from({ length: 100 }, (_, index) => ({
    id: 1000 + index,
    head: 2,
  }));

  test("the latest history that a run of this repository's branches published is read", async () => {
    expect(
      await latestHistory([
        [
          { id: 5, head: 2 },
          { id: 6, head: 1, expired: true },
          { id: 7, head: 1 },
          { id: 8, head: 1 },
        ],
      ]),
    ).toEqual({ downloads: ["7"], isRead: true, listings: 1 });
  });

  test("the latest history is looked for page by page until one is found", async () => {
    expect(
      await latestHistory([
        otherPage,
        otherPage,
        [{ id: 7, head: 1 }],
        [{ id: 8, head: 1 }],
      ]),
    ).toEqual({ downloads: ["7"], isRead: true, listings: 3 });
  });

  test("without a history the lookup ends with the pages", async () => {
    for (const [pages, listings] of [
      [[], 1],
      [[otherPage], 2],
      [[otherPage, [{ id: 9, head: 2 }]], 2],
    ] as const) {
      expect(await latestHistory(pages)).toEqual({
        downloads: [],
        isRead: false,
        listings,
      });
    }
  });
});

describe("check flakes", () => {
  const source = {
    createdAt: at(2),
    url: "https://github.com/stella/stella/actions/runs/1",
    tests: [],
    headSha: sha(1),
    checks: [{ job: "ci-checks (ubuntu)", step: "Typecheck" }],
  };

  test("a successful run that skipped the failed step is not flaky", () => {
    expect(
      findFlakyChecks(
        evidence({
          digests: [source],
          runs: [
            {
              headSha: sha(1),
              conclusion: "success",
              startedAt: at(1),
              successfulChecks: [
                { job: "ci-checks (ubuntu)", step: "Checkout" },
              ],
            },
          ],
        }),
      ),
    ).toEqual([]);
  });

  test("a successful receipt for the same job and step is flaky", () => {
    const runSource = {
      createdAt: at(2),
      url: "https://github.com/stella/stella/actions/runs/1",
      tests: [],
    };
    expect(
      findFlakyChecks(
        evidence({
          digests: [
            {
              ...runSource,
              headSha: sha(1),
              checks: [
                { job: "ci-checks", step: "Typecheck" },
                { job: "ci-result", step: "Aggregate" },
              ],
            },
            {
              ...runSource,
              headSha: sha(2),
              checks: [{ job: "lint", step: "Lint" }],
            },
          ],
          runs: [
            {
              headSha: sha(1),
              conclusion: "success",
              startedAt: at(1),
              successfulChecks: [
                { job: "ci-checks (macos)", step: "Typecheck" },
              ],
            },
            {
              headSha: sha(3),
              conclusion: "success",
              startedAt: at(1),
              successfulChecks: [],
            },
          ],
        }),
      ),
    ).toEqual([
      {
        job: "ci-checks",
        step: "Typecheck",
        flakyFailures: 1,
        commits: 1,
        lastSeen: at(2),
      },
    ]);
  });
});

describe("CODEOWNERS proposals", () => {
  const candidates = [
    {
      id: ID,
      commits: [sha(1)],
      evidenceKind: "same-commit" as const,
      branches: 0,
      observations: [retryPass(1)],
    },
  ];

  test("last matching pattern wins, including directory patterns", () => {
    const owners = resolveOwners(
      "*.test.ts @broad\napps/web/ @directory\n/apps/web/src/widget.test.ts @specific\n",
      [FILE],
    );
    expect(owners.get(FILE)).toBe("specific");
    expect(resolveOwners("apps/web/ @directory\n", [FILE]).get(FILE)).toBe(
      "directory",
    );
  });

  test("patterns anchor and cover directories as GitHub's CODEOWNERS does", () => {
    const paths = [
      "scripts/a.test.ts",
      "packages/scripts/src/b.test.ts",
      "apps/api/src/c.test.ts",
      "package.json",
      "apps/web/package.json",
    ];
    const owned = (content: string) =>
      [...resolveOwners(content, paths).keys()].toSorted();
    // An unanchored directory pattern matches that directory at any depth.
    expect(owned("scripts/ @s\n")).toEqual([
      "packages/scripts/src/b.test.ts",
      "scripts/a.test.ts",
    ]);
    // A rooted path without a trailing slash also covers a directory's contents.
    expect(owned("/apps/api @api\n")).toEqual(["apps/api/src/c.test.ts"]);
    // A leading slash anchors a file to the root; without one it matches anywhere.
    expect(owned("/package.json @root\n")).toEqual(["package.json"]);
    expect(owned("package.json @any\n")).toEqual([
      "apps/web/package.json",
      "package.json",
    ]);
    // An inner slash anchors the pattern too.
    expect(owned("src/c.test.ts @inner\n")).toEqual([]);
  });

  test("an unmatched test needs an owner and gets no entry", () => {
    const proposal = proposeQuarantine({
      registry: empty,
      candidates,
      owners: resolveOwners("scripts/ @scripts\n", [FILE]),
      now: NOW,
    });
    expect(proposal.added).toEqual([]);
    expect(proposal.unowned).toEqual(candidates);
    expect(
      proposalBody({
        proposal,
        tests: { [ID]: [retryPass(1)] },
        flakyChecks: [],
      }),
    ).toContain("## Needs an owner");
  });

  test("a team-owned rule produces a valid canonical proposal", () => {
    const proposal = proposeQuarantine({
      registry: empty,
      candidates,
      owners: resolveOwners("apps/web/ @stella/quality-team\n", [FILE]),
      now: NOW,
    });
    expect(proposal.added.at(0)?.owner).toBe("stella/quality-team");
    const serialized = serializeRegistry(proposal.registry);
    expect(parseRegistry(JSON.parse(serialized))).toMatchObject({
      status: "valid",
    });
    expect(serialized).toBe(serializeRegistry(proposal.registry));
  });
});

test("the job summary reports an unreadable record as a warning and never fails the job", () => {
  const reports = mkdtempSync(path.join(tmpdir(), "flaky-test-report-"));
  try {
    // A test process killed mid-write leaves a truncated line.
    writeFileSync(
      path.join(reports, "1-killed.jsonl"),
      '{"type":"failed","id":',
    );
    const run = Bun.spawnSync(
      [
        process.execPath,
        "scripts/flaky-test-history.ts",
        "job-summary",
        "--reports",
        reports,
      ],
      { cwd: path.join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(run.stdout.toString()).toContain(
      "::warning title=Quarantine report unavailable::",
    );
  } finally {
    rmSync(reports, { recursive: true, force: true });
  }
});
