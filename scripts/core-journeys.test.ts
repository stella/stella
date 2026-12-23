import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import {
  EVIDENCE_ANNOTATION,
  isBrowserWrite,
  writeDomain,
} from "../apps/web/e2e/core/evidence";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
  unregisteredWorkflows,
  type WorkflowTag,
  workflowVerdicts,
} from "../apps/web/e2e/core/workflows";
import {
  journeyReport,
  parseFirstRun,
  parseSecondRun,
  uncoveredDomains,
} from "./core-journeys";
import {
  LOCAL_RUN_SUITE,
  localRunGapResult,
  ownSuiteResult,
} from "./core-journeys-own-suites";
import {
  attemptsOfParts,
  type JourneyPart,
  selectReports,
} from "./core-journeys-parts";
import { parseRegistry } from "./flaky-test-quarantine";
import { writeCapabilities } from "./workflow-evidence";

const root = path.resolve(import.meta.dir, "..");
const tags = Object.values(CORE_WORKFLOW);
const writes = writeCapabilities(
  readFileSync(path.join(root, "docs/capability-coverage.md"), "utf-8"),
);
const workflow = readFileSync(
  path.join(root, ".github/workflows/core-journeys.yml"),
  "utf-8",
);

const passedSuite = {
  name: LOCAL_RUN_SUITE,
  passed: true,
  detail: "passed",
};
const onePart: JourneyPart[] = [{ part: 1, attempt: 1, report: "present" }];

type FixtureRun = Parameters<typeof workflowVerdicts>[0][number];

type FixtureOutcome = "passed" | "failed" | "passed without evidence";

/** One journey as Playwright reports it. */
const journeyRun = (
  tag: WorkflowTag,
  outcome: FixtureOutcome = "passed",
): FixtureRun => ({
  title: `journey ${tag}`,
  tags: [tag],
  expectedStatus: "passed",
  results: [
    {
      status: outcome === "failed" ? "failed" : "passed",
      annotations:
        outcome === "passed without evidence"
          ? []
          : REQUIRED_EVIDENCE[tag].map((description) => ({
              type: EVIDENCE_ANNOTATION,
              description,
            })),
    },
  ],
});

const half = Math.ceil(tags.length / 2);
const partTags = { 1: tags.slice(0, half), 2: tags.slice(half) } as const;

/** The report of a part in which every journey passed but the named ones. */
const partRuns = (
  part: 1 | 2,
  others: ReadonlyMap<WorkflowTag, FixtureOutcome> = new Map(),
) => partTags[part].map((tag) => journeyRun(tag, others.get(tag)));

type SecondRunResults = {
  passed: readonly WorkflowTag[];
  failed?: readonly WorkflowTag[];
  skipped?: readonly WorkflowTag[];
};

/** The suite of one file in Playwright's JSON report, with a nested group. */
const secondRunSuite = ({
  passed,
  failed = [],
  skipped = [],
}: SecondRunResults) => {
  const specs = (
    journeys: readonly WorkflowTag[],
    status: "passed" | "failed" | "skipped",
  ) =>
    journeys.map((tag) => ({
      // Playwright calls a skipped test ok.
      ok: status !== "failed",
      tags: [tag.slice(1)],
      tests: [{ results: [{ status }] }],
    }));
  return {
    specs: [...specs(failed, "failed"), ...specs(skipped, "skipped")],
    suites: [{ specs: specs(passed, "passed") }],
  };
};

type PartReports = {
  first?: readonly FixtureRun[];
  second?: SecondRunResults;
};

/** The parts that ran in one attempt, with the reports they uploaded. */
type Attempt = Record<number, PartReports>;

const runsSchema = v.array(
  v.custom<FixtureRun>((run) => typeof run === "object"),
);

/**
 * Judges the attempts as the workflow does, with data in place of Playwright's
 * reports and their merge; core-journeys-playwright.test.ts covers the real
 * ones. Every call has a directory of its own.
 */
const judge = (attempts: readonly Attempt[]) => {
  const directory = mkdtempSync(path.join(tmpdir(), "core-journeys-"));
  try {
    const artifacts = path.join(directory, "artifacts");
    const out = path.join(directory, "reports");
    const upload = (artifact: string, report: unknown) => {
      if (report !== undefined) {
        const target = path.join(artifacts, artifact);
        mkdirSync(target, { recursive: true });
        writeFileSync(
          path.join(target, `${artifact}.zip`),
          JSON.stringify(report),
        );
      }
    };
    // GitHub lists a job that did not run again with its original start time.
    const listed = new Map<string, string>();
    const responses = attempts.map((parts, index) => {
      const attempt = index + 1;
      for (const [part, { first, second }] of Object.entries(parts)) {
        listed.set(`Journeys (part ${part})`, `start ${String(attempt)}`);
        const name = `part-${part}-attempt-${String(attempt)}`;
        upload(`core-journeys-${name}`, first);
        upload(
          `core-journeys-second-run-${name}`,
          second && secondRunSuite(second),
        );
      }
      return {
        attempt,
        response: {
          jobs: [
            ...[...listed].map(([name, startedAt]) => ({
              name,
              started_at: startedAt,
            })),
            { name: "Verdict", started_at: null },
          ],
        },
      };
    });
    const parts = selectReports({ attempts: responses, artifacts, out });
    const selected = (folder: string): unknown[] => {
      const source = path.join(out, folder);
      return existsSync(source)
        ? readdirSync(source).flatMap((file): unknown =>
            JSON.parse(readFileSync(path.join(source, file), "utf-8")),
          )
        : [];
    };
    const runs = v.parse(runsSchema, selected("first-run"));
    const secondSuites = selected("second-run");
    return journeyReport({
      // The merge of no reports leaves no verdict file.
      firstRun:
        runs.length === 0
          ? undefined
          : parseFirstRun({
              status: runs.every(
                ({ results }) => results[0]?.status === "passed",
              )
                ? "passed"
                : "failed",
              verdicts: workflowVerdicts(runs),
              unregistered: unregisteredWorkflows(runs),
            }),
      parts,
      secondRun: parseSecondRun(
        secondSuites.length === 0
          ? { status: "missing" }
          : { status: "read", value: { suites: secondSuites } },
      ),
      ownSuites: [passedSuite],
      writes,
    });
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const nameOf = (tag: string) => tag.replace("@core-", "");
const [broken, flaky] = partTags[1];
if (!broken || !flaky) {
  panic("The first part needs two journeys");
}
const green = { first: partRuns(2) };
const oneFailed = new Map([[broken, "failed"]] as const);
const bothFailed = new Map([
  [broken, "failed"],
  [flaky, "failed"],
] as const);

test("two green parts pass, and a part without a report fails the night", () => {
  const complete = judge([{ 1: { first: partRuns(1) }, 2: green }]);
  expect(complete.headline).toBe(`All ${String(tags.length)} journeys passed`);
  expect(complete.passed).toBe(true);
  expect(complete.summary).toContain("### NOT COVERED");

  const partial = judge([{ 1: {}, 2: green }]);
  expect(partial.passed).toBe(false);
  expect(partial.headline).toBe(
    `Not run: ${partTags[1].map(nameOf).join(", ")}. Part 1 left no report in attempt 1`,
  );

  const none = judge([{ 1: {}, 2: {} }]);
  expect(none.passed).toBe(false);
  expect(none.headline).toBe("No complete result: no journey is proven");
});

test("a journey that passed without its evidence fails the night", () => {
  const first = partRuns(1, new Map([[broken, "passed without evidence"]]));
  const unproven = judge([{ 1: { first }, 2: green }]);
  expect(unproven.passed).toBe(false);
  expect(unproven.headline).toBe(`Failed: ${nameOf(broken)}`);
});

test("a gap of the local run suite fails the night only once its last day is over", () => {
  const gap = {
    group: "chat",
    scenario: "steps",
    harness: "codex",
    type: "open",
    reason: "no-test",
    until: "2026-03-10",
  } as const;
  const on = (day: string) =>
    localRunGapResult([gap], Temporal.PlainDate.from(day));
  expect(on("2026-03-10")).toMatchObject({
    passed: true,
    detail: "1 open gaps, none past its last day",
  });
  expect(on("2026-03-11")).toMatchObject({
    passed: false,
    detail: "gaps past their last day: chat steps @agent-codex (2026-03-10)",
  });
});

describe("a suite with its own workflow", () => {
  const commit = "night-commit";
  const run = (number: number, change = {}) => ({
    run_number: number,
    event: "push",
    head_branch: "main",
    head_sha: commit,
    status: "completed",
    conclusion: "success",
    html_url: `run-${String(number)}`,
    ...change,
  });
  const resultOf = (runs: unknown) =>
    ownSuiteResult({ name: LOCAL_RUN_SUITE, runs, commit });
  const failed = { conclusion: "failure" };
  const older = { head_sha: "older-commit" };

  test.each([
    ["the commit's own run", [run(1)], true, "passed (run-1)"],
    ["the newest in any order", [run(1), run(2, failed)], false, "run-2"],
    ["the newest after a failure", [run(2), run(1, failed)], true, "run-2"],
    [
      "a timed out run",
      [run(1, { conclusion: "timed_out" })],
      false,
      "timed_out (run-1)",
    ],
    [
      "no earlier commit after a cancelled run",
      [run(2, { conclusion: "cancelled" }), run(1, older)],
      false,
      "unknown, cancelled (run-2)",
    ],
    [
      "no earlier commit after a skipped run",
      [run(2, { conclusion: "skipped" }), run(1, older)],
      false,
      "unknown, skipped (run-2)",
    ],
    [
      "no earlier commit while the run goes on",
      [run(2, { status: "in_progress", conclusion: null }), run(1, older)],
      false,
      "unknown, in_progress (run-2)",
    ],
    [
      "no earlier commit when none started",
      [run(1, older)],
      false,
      "unknown, no run",
    ],
    [
      "main's own pushes only",
      [run(2, { event: "pull_request" }), run(1, { head_branch: "topic" })],
      false,
      "unknown, no run",
    ],
    ["no run at all", [], false, "unknown, no run"],
  ] as const)("counts %s", (_label, runs, passed, detail) => {
    const result = resultOf({ workflow_runs: runs });
    expect(result.passed).toBe(passed);
    expect(result.detail).toContain(detail);
  });

  test("an unreadable list fails", () => {
    for (const runs of [undefined, {}, { workflow_runs: [{}] }]) {
      expect(resultOf(runs)).toMatchObject({
        passed: false,
        detail: "unknown, its runs could not be read",
      });
    }
  });

  test("a failed suite fails a night whose journeys all passed", () => {
    const report = journeyReport({
      firstRun: parseFirstRun({
        status: "passed",
        verdicts: workflowVerdicts([...partRuns(1), ...partRuns(2)]),
        unregistered: [],
      }),
      parts: onePart,
      secondRun: parseSecondRun({ status: "missing" }),
      ownSuites: [resultOf({ workflow_runs: [run(1, failed)] })],
      writes,
    });
    expect(report.passed).toBe(false);
    expect(report.headline).toBe("Local run suite: failure (run-1)");
  });
});

test("a second run names a journey flaky and never makes the night green", () => {
  const first = partRuns(1, bothFailed);
  const one = judge([
    { 1: { first, second: { passed: [flaky], failed: [broken] } }, 2: green },
  ]);
  expect(one.passed).toBe(false);
  expect(one.headline).toBe(
    `Failed: ${nameOf(broken)}. Flaky: ${nameOf(flaky)}`,
  );
  // A journey that was skipped the second time proved nothing.
  const skipped = judge([
    { 1: { first, second: { passed: [flaky], skipped: [broken] } }, 2: green },
  ]);
  expect(skipped.headline).toBe(one.headline);
  // Even with every failure passing the second time, the night stays red.
  const all = judge([
    { 1: { first, second: { passed: [broken, flaky] } }, 2: green },
  ]);
  expect(all.passed).toBe(false);
  expect(all.headline).toBe(`Flaky: ${nameOf(broken)}, ${nameOf(flaky)}`);
});

test("a second run that cannot be read costs only the flaky label", () => {
  const firstRun = parseFirstRun({
    status: "failed",
    verdicts: workflowVerdicts([...partRuns(1, bothFailed), ...partRuns(2)]),
    unregistered: [],
  });
  for (const secondRun of [
    parseSecondRun({ status: "unreadable" }),
    parseSecondRun({ status: "read", value: [] }),
  ]) {
    const report = journeyReport({
      firstRun,
      parts: onePart,
      secondRun,
      ownSuites: [passedSuite],
      writes,
    });
    expect(report.passed).toBe(false);
    expect(report.headline).toBe(`Failed: ${nameOf(broken)}, ${nameOf(flaky)}`);
    expect(report.summary).toContain("The second run could not be read");
  }
});

test("each part counts with the newest attempt it ran in", () => {
  const red = { first: partRuns(1, oneFailed), second: { passed: [broken] } };

  // Only the failed part ran again; the green one stays at attempt 1.
  const fixed = judge([{ 1: red, 2: green }, { 1: { first: partRuns(1) } }]);
  expect(fixed.passed, fixed.headline).toBe(true);
  expect(fixed.summary).toContain(
    "Reports: part 1 from attempt 2, part 2 from attempt 1",
  );

  // A second run belongs to its own attempt only.
  const stillRed = judge([
    { 1: red, 2: green },
    { 1: { first: partRuns(1, oneFailed) } },
  ]);
  expect(stillRed.passed).toBe(false);
  expect(stillRed.headline).toBe(`Failed: ${nameOf(broken)}`);

  // An earlier green report never stands in for a newer attempt.
  const silent = judge([
    { 1: { first: partRuns(1) }, 2: green },
    { 1: { second: { passed: [broken] } } },
  ]);
  expect(silent.passed).toBe(false);
  expect(silent.headline).toContain("Part 1 left no report in attempt 2");
});

test("a part that an attempt does not list stays at its earlier attempt", () => {
  const job = (part: number, startedAt: string) => ({
    name: `Journeys (part ${String(part)})`,
    started_at: startedAt,
  });
  expect(
    attemptsOfParts([
      { attempt: 3, response: { jobs: [job(1, "c"), job(2, "a")] } },
      { attempt: 1, response: { jobs: [job(1, "a"), job(2, "a")] } },
      { attempt: 2, response: { jobs: [job(1, "b")] } },
    ]),
  ).toEqual([
    { part: 1, attempt: 3 },
    { part: 2, attempt: 1 },
  ]);
});

const passing = {
  status: "passed",
  unregistered: [],
  verdicts: tags.map((tag) => ({ tag, outcome: "passed", failures: [] })),
};
const reportOf = (value: unknown) =>
  journeyReport({
    firstRun: parseFirstRun(value),
    parts: onePart,
    secondRun: { status: "none" },
    ownSuites: [passedSuite],
    writes,
  });

test("only a complete, clean first run passes", () => {
  expect(reportOf(passing).passed).toBe(true);
  for (const value of [
    undefined,
    {},
    { ...passing, verdicts: passing.verdicts.slice(1) },
    { ...passing, verdicts: [...passing.verdicts, passing.verdicts[0]] },
    { ...passing, status: "failed" },
    { ...passing, unregistered: ["Expected one registered workflow"] },
  ]) {
    expect(reportOf(value).passed, JSON.stringify(value)).toBe(false);
  }
});

test("NOT COVERED follows the capability catalogue and the journeys that passed", () => {
  const domains = new Set(writes.map((id) => id.split(".").at(0)));
  const kinds = Object.values(REQUIRED_EVIDENCE).flat().filter(isBrowserWrite);
  expect(kinds.length).toBeGreaterThan(0);
  for (const domain of kinds.map(writeDomain)) {
    if (domain !== null) {
      expect(domains).toContain(domain);
    }
  }
  expect(uncoveredDomains([], writes)).toEqual(
    [...domains].map((domain) => domain ?? panic("Missing domain")).toSorted(),
  );
  expect(uncoveredDomains([], writes)).toContain("tasks");
  expect(uncoveredDomains([CORE_WORKFLOW.taskName], writes)).not.toContain(
    "tasks",
  );
});

test("the flaky-test quarantine refuses a journey", () => {
  const quarantined = parseRegistry({
    entries: [
      {
        id: "apps/web/e2e/core/task-name.spec.ts::closing the task inspector commits the focused name field",
        owner: "octocat",
        reason: "Fails intermittently under load.",
        created: "2026-10-01",
        expires: "2026-10-15",
      },
    ],
  });
  expect(quarantined.status).toBe("invalid");
});

const stepsSchema = v.array(
  v.looseObject({
    id: v.optional(v.string()),
    name: v.optional(v.string()),
    if: v.optional(v.string()),
    run: v.optional(v.string(), ""),
    with: v.optional(v.looseObject({ name: v.optional(v.string()) })),
    "continue-on-error": v.optional(v.unknown()),
  }),
);
const { jobs } = v.parse(
  v.object({
    jobs: v.object({
      journeys: v.object({ name: v.string(), steps: stepsSchema }),
      verdict: v.object({
        needs: v.string(),
        if: v.string(),
        steps: stepsSchema,
      }),
    }),
  }),
  Bun.YAML.parse(workflow),
);

test("the workflow keeps every journey failure visible", () => {
  const { steps } = jobs.journeys;
  const first = steps.find(({ id }) => id === "first-run");
  expect(first?.["continue-on-error"]).toBeUndefined();
  expect(first?.run).toMatch(
    /--shard=\$\{\{ matrix\.part \}\}\/\$\{\{ strategy\.job-total \}\}/u,
  );
  // The verdict finds a part by its job name, and its reports by attempt.
  const part = `\${{ matrix.part }}`;
  expect(
    attemptsOfParts([
      {
        attempt: 1,
        response: {
          jobs: [
            { name: jobs.journeys.name.replace(part, "2"), started_at: "" },
          ],
        },
      },
    ]),
  ).toEqual([{ part: 2, attempt: 1 }]);
  const attempt = `\${{ github.run_attempt }}`;
  const uploads = steps.flatMap((step) => step.with?.name ?? []);
  expect(uploads).toEqual([
    `core-journeys-part-${part}-attempt-${attempt}`,
    `core-journeys-second-run-part-${part}-attempt-${attempt}`,
    `core-journeys-server-logs-${part}-attempt-${attempt}`,
  ]);
  expect(steps.find(({ name }) => name === "Upload server logs")?.if).toContain(
    "failure()",
  );
  // The verdict also runs after a failed part.
  expect(jobs.verdict.needs).toBe("journeys");
  expect(jobs.verdict.if).toContain("!cancelled()");
});

const SECOND_RUN_REPORTS = ".cache/core-journeys/reports/second-run";

test("only the first runs' reports are required for the verdict", () => {
  const { steps } = jobs.verdict;
  const reports = ["core-journeys-part-1-attempt-1"];
  const secondReports = ["core-journeys-second-run-part-1-attempt-1"];
  const downloads = steps.flatMap(({ id, run, ...step }) => {
    const pattern = /--pattern '([^']+)'/u.exec(run)?.at(1);
    return pattern === undefined
      ? []
      : [
          {
            id,
            optional: step["continue-on-error"] === true,
            matched: [...reports, ...secondReports].filter((name) =>
              new Bun.Glob(pattern).match(name),
            ),
          },
        ];
  });
  expect(downloads).toEqual([
    { id: "first-reports", optional: false, matched: reports },
    { id: "second-reports", optional: true, matched: secondReports },
  ]);

  // A second run that was lost is unreadable, never "there was none".
  const written = (name: string, env: Record<string, string>) => {
    const step =
      steps.find((candidate) => candidate.name === name) ??
      panic(`The step "${name}" is missing`);
    const directory = mkdtempSync(path.join(tmpdir(), "core-journeys-"));
    try {
      const file = path.join(directory, "second-run.json");
      const folder = path.join(directory, SECOND_RUN_REPORTS);
      mkdirSync(path.join(directory, "apps/web"), { recursive: true });
      mkdirSync(folder, { recursive: true });
      if (env["REPORT"] !== undefined) {
        writeFileSync(path.join(folder, "part-1.zip"), env["REPORT"]);
      }
      // The scripts themselves do nothing here, and Playwright's merge fails.
      const { exitCode, stderr } = Bun.spawnSync(
        [
          "bash",
          "-eo",
          "pipefail",
          "-c",
          `bun() { [[ "$1" != run ]]; }\n${step.run}`,
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            ...env,
            CORE_VERDICT_FILE: path.join(directory, "verdict.json"),
            GITHUB_REF: "refs/heads/main",
            GITHUB_SHA: "commit",
            GITHUB_WORKSPACE: directory,
            LOCAL_RUNS_FILE: path.join(directory, "local-runs.json"),
            SECOND_RUN_FILE: file,
          },
        },
      );
      return {
        exitCode,
        stderr: stderr.toString(),
        file: existsSync(file) ? readFileSync(file, "utf-8") : undefined,
      };
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  };
  const merge = "Merge the second runs' reports";
  const verdict = "Report the verdict";
  const none = { exitCode: 0, stderr: "", file: undefined };
  expect(written(merge, {})).toEqual(none);
  expect(written(merge, { REPORT: "cut" })).toEqual({
    ...none,
    exitCode: 1,
    file: "",
  });
  expect(written(verdict, { SECOND_DOWNLOAD: "success" })).toEqual(none);
  expect(written(verdict, { SECOND_DOWNLOAD: "failure" })).toEqual({
    ...none,
    file: "",
  });
});
