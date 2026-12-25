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

import { isBrowserWrite, writeDomain } from "../apps/web/e2e/core/evidence";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
  requiredAnnotations,
  unregisteredWorkflows,
  type WorkflowTag,
  workflowVerdicts,
} from "../apps/web/e2e/core/workflows";
import {
  evidenceNote,
  expectedTests,
  harnessTag,
  LOCAL_RUN_EVIDENCE_ANNOTATION,
} from "../apps/web/e2e/local-run/scenarios";
import { localRunReport } from "../apps/web/e2e/local-run/verdict";
import { writeCapabilities } from "./capability-document";
import {
  journeyReport,
  parseFirstRun,
  parseSecondRun,
  uncoveredDomains,
} from "./core-journeys";
import {
  LOCAL_RUN_SUITE,
  localRunGapResult,
  localRunSuiteResult,
} from "./core-journeys-local-runs";
import {
  attemptsOfParts,
  PART_SUITES,
  type ReportPart,
  selectReports,
} from "./core-journeys-parts";
import { parseRegistry } from "./flaky-test-quarantine";

const root = path.resolve(import.meta.dir, "..");
const tags = Object.values(CORE_WORKFLOW);
const writes = writeCapabilities(
  readFileSync(path.join(root, "docs/capability-coverage.md"), "utf-8"),
);
const readWorkflow = (file: string): unknown =>
  Bun.YAML.parse(
    readFileSync(path.join(root, ".github/workflows", file), "utf-8"),
  );

const passedSuite = {
  name: LOCAL_RUN_SUITE,
  passed: true,
  detail: "passed",
  lines: [],
};
const onePart: ReportPart[] = [{ part: 1, attempt: 1, report: "present" }];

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
        outcome === "passed without evidence" ? [] : requiredAnnotations(tag),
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

/** The jobs that ran in one attempt, and the artifacts they uploaded. */
type AttemptFixture = {
  jobs: readonly string[];
  uploads: readonly { artifact: string; report: unknown }[];
};

/**
 * Selects the reports of a night as the workflow does, with data in place of
 * Playwright's reports; core-journeys-playwright.test.ts covers the real ones.
 * Every call has a directory of its own.
 */
const selectedReports = (attempts: readonly AttemptFixture[]) => {
  const directory = mkdtempSync(path.join(tmpdir(), "core-journeys-"));
  try {
    const artifacts = path.join(directory, "artifacts");
    const out = path.join(directory, "reports");
    // GitHub lists a job that did not run again with its original start time.
    const listed = new Map<string, string>();
    const responses = attempts.map((fixture, index) => {
      const attempt = index + 1;
      for (const job of fixture.jobs) {
        listed.set(job, `start ${String(attempt)}`);
      }
      for (const { artifact, report } of fixture.uploads) {
        const target = path.join(artifacts, artifact);
        mkdirSync(target, { recursive: true });
        writeFileSync(
          path.join(target, `${artifact}.zip`),
          JSON.stringify(report),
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
    mkdirSync(out);
    const parts = selectReports({ attempts: responses, artifacts, out });
    const selected = new Map(
      readdirSync(out).map((folder) => [
        folder,
        readdirSync(path.join(out, folder)).map((file): unknown =>
          JSON.parse(readFileSync(path.join(out, folder, file), "utf-8")),
        ),
      ]),
    );
    return { parts, reports: (folder: string) => selected.get(folder) ?? [] };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

/** Judges the journeys of the attempts; the local run suite passed. */
const judge = (attempts: readonly Attempt[]) => {
  const { parts, reports } = selectedReports(
    attempts.map((ran, index) => ({
      jobs: Object.keys(ran).map((part) => `Journeys (part ${part})`),
      uploads: Object.entries(ran).flatMap(([part, { first, second }]) => {
        const name = `part-${part}-attempt-${String(index + 1)}`;
        return [
          ...(first
            ? [{ artifact: `core-journeys-${name}`, report: first }]
            : []),
          ...(second
            ? [
                {
                  artifact: `core-journeys-second-run-${name}`,
                  report: secondRunSuite(second),
                },
              ]
            : []),
        ];
      }),
    })),
  );
  const runs = v.parse(runsSchema, reports("first-run").flat());
  const secondSuites = reports("second-run");
  return journeyReport({
    // The merge of no reports leaves no verdict file.
    firstRun:
      runs.length === 0
        ? undefined
        : parseFirstRun({
            status: runs.every(({ results }) => results[0]?.status === "passed")
              ? "passed"
              : "failed",
            verdicts: workflowVerdicts(runs),
            unregistered: unregisteredWorkflows(runs),
          }),
    parts: parts.journeys,
    secondRun: parseSecondRun(
      secondSuites.length === 0
        ? { status: "missing" }
        : { status: "read", value: { suites: secondSuites } },
    ),
    localRuns: [passedSuite],
    writes,
  });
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

const passing = {
  status: "passed",
  unregistered: [],
  verdicts: tags.map((tag) => ({ tag, outcome: "passed", failures: [] })),
};

test("a gap of the local run suite fails the night only once its last day is over", () => {
  const gap = {
    group: "chat",
    scenario: "steps",
    harness: "codex",
    type: "open",
    reason: "no-test",
    until: "2026-03-10",
  } as const;
  const on = (day: string) => localRunGapResult([gap], day);
  expect(on("2026-03-10")).toMatchObject({
    passed: true,
    detail: "1 open gaps, none past its last day",
  });
  expect(on("2026-03-11")).toMatchObject({
    passed: false,
    detail: "1 gaps past their last day",
    lines: ["chat steps @agent-codex (2026-03-10)"],
  });
});

describe("the local run suite", () => {
  const scenarios = expectedTests().map(
    ({ tag, harness, evidence }): FixtureRun => ({
      title: `${tag} on ${harness}`,
      tags: [tag, harnessTag(harness)],
      expectedStatus: "passed",
      results: [
        {
          status: "passed",
          annotations: evidence.map((kind) => ({
            type: LOCAL_RUN_EVIDENCE_ANNOTATION,
            description: evidenceNote(harness, kind),
          })),
        },
      ],
    }),
  );
  const [subject, ...others] = scenarios;
  const [expected] = expectedTests();
  const result = subject?.results[0];
  if (!subject || !expected || !result) {
    panic("The local run suite lists no scenario");
  }
  const total = String(scenarios.length);
  const line = (outcome: string) =>
    `${outcome} · ${expected.tag} · ${expected.harness}`;
  const middle = Math.ceil(others.length / 2);
  const partOne = [subject, ...others.slice(0, middle)];
  const partTwo = others.slice(middle);

  type LocalPart = readonly FixtureRun[] | "no report" | "unreadable report";
  /** The parts that ran in one attempt. */
  type LocalAttempt = Record<number, LocalPart>;

  /** Judges the attempts as the workflow does; every journey passed. */
  const night = (attempts: readonly LocalAttempt[], ended = "passed") => {
    const { parts, reports } = selectedReports(
      attempts.map((local, index) => ({
        jobs: Object.keys(local).map(
          (part) =>
            `Local runs / Chats on the member's computer (part ${part})`,
        ),
        uploads: Object.entries(local).flatMap(([part, report]) =>
          report === "no report"
            ? []
            : [
                {
                  artifact: `local-run-part-${part}-attempt-${String(index + 1)}`,
                  report,
                },
              ],
        ),
      })),
    );
    const uploaded = reports("local-runs");
    const merged = uploaded.flatMap((report) =>
      report === "unreadable report" ? [] : v.parse(runsSchema, report),
    );
    const { verdicts, unlisted } = localRunReport(merged);
    // The merge leaves nothing without a report, or with one it cannot read.
    const readable =
      uploaded.length > 0 && !uploaded.includes("unreadable report");
    return journeyReport({
      firstRun: parseFirstRun(passing),
      parts: onePart,
      secondRun: { status: "none" },
      localRuns: [
        localRunSuiteResult({
          report: readable ? { status: ended, verdicts, unlisted } : undefined,
          parts: parts.localRuns,
        }),
      ],
      writes,
    });
  };

  test("passes when every listed scenario passed at once, in any part", () => {
    const whole = night([{ 1: partOne, 2: partTwo }]);
    expect(whole.passed, whole.headline).toBe(true);
    expect(whole.summary).toContain(
      `- Local run suite: ${total} of ${total} scenarios passed`,
    );
  });

  test.each([
    ["missing", []],
    [
      "skipped",
      [
        {
          ...subject,
          expectedStatus: "skipped",
          results: [{ ...result, status: "skipped" }],
        },
      ],
    ],
    [
      "retried",
      [{ ...subject, results: [{ ...result, status: "failed" }, result] }],
    ],
    ["duplicate", [subject, subject]],
    ["failed", [{ ...subject, results: [{ ...result, status: "failed" }] }]],
  ] as const)(
    "a %s scenario fails the night, by name and agent",
    (outcome, runs) => {
      const red = night([{ 1: [...runs, ...others], 2: [] }]);
      expect(red.passed).toBe(false);
      expect(red.headline).toBe(
        `Local run suite: ${String(others.length)} of ${total} scenarios passed; ${line(outcome)}`,
      );
      expect(red.summary).toContain(`\n  - ${line(outcome)}\n`);
    },
  );

  test("a scenario that ran in the cloud unnoticed fails the night", () => {
    const proven =
      scenarios.find(({ results }) => results[0]?.annotations.length) ??
      panic("No scenario shows evidence");
    const cloud = scenarios.map((run) =>
      run === proven
        ? { ...run, results: [{ ...result, annotations: [] }] }
        : run,
    );
    const red = night([{ 1: cloud, 2: [] }]);
    expect(red.passed).toBe(false);
    expect(red.summary).toContain("· no ran-on-computer");
  });

  test("a part without a report fails the night with each of its scenarios", () => {
    const red = night([{ 1: "no report", 2: partTwo }]);
    expect(red.passed).toBe(false);
    expect(red.headline).toContain(
      `${String(partTwo.length)} of ${total} scenarios passed; part 1 left no report in attempt 1; ${line("missing")}`,
    );
    for (const { tags: names } of partOne) {
      expect(red.summary).toContain(`missing · ${String(names[0])} · `);
    }
  });

  test("a part's earlier report never stands in for its newest attempt", () => {
    const red = night([{ 1: partOne, 2: partTwo }, { 1: "no report" }]);
    expect(red.passed).toBe(false);
    expect(red.headline).toContain("part 1 left no report in attempt 2");

    const fixed = night([{ 1: "no report", 2: partTwo }, { 1: partOne }]);
    expect(fixed.passed, fixed.headline).toBe(true);
  });

  test.each([
    ["never started", {}],
    ["left no report", { 1: "no report", 2: "no report" }],
    ["left one that cannot be read", { 1: partOne, 2: "unreadable report" }],
  ] as const)("a suite that %s is unknown, never green", (_label, attempt) => {
    const unknown = night([attempt]);
    expect(unknown.passed).toBe(false);
    expect(unknown.headline).toStartWith(
      "Local run suite: unknown, it left no complete report",
    );
  });

  test("a report that judges another list of scenarios is unknown", () => {
    const { verdicts, unlisted } = localRunReport(scenarios);
    const [first] = verdicts;
    const parts: ReportPart[] = [{ part: 1, attempt: 1, report: "present" }];
    const resultOf = (report: unknown) =>
      localRunSuiteResult({ report, parts });
    expect(resultOf({ status: "passed", verdicts, unlisted }).passed).toBe(
      true,
    );
    for (const report of [
      {},
      { status: "passed", verdicts: [], unlisted },
      { status: "passed", verdicts: verdicts.slice(1), unlisted },
      { status: "passed", verdicts: [...verdicts, first], unlisted },
      {
        status: "passed",
        verdicts: [...verdicts.slice(1), verdicts.at(-1)],
        unlisted,
      },
    ]) {
      expect(resultOf(report)).toMatchObject({
        passed: false,
        detail: "unknown, it left no complete report",
      });
    }
  });

  test("a test no scenario lists, or an error outside them, fails the night", () => {
    const stray = { ...subject, title: "stray", tags: [] };
    const unlisted = night([{ 1: [...scenarios, stray], 2: [] }]);
    expect(unlisted.passed).toBe(false);
    expect(unlisted.headline).toContain('No scenario lists "stray"');

    const ended = night([{ 1: partOne, 2: partTwo }], "failed");
    expect(ended.passed).toBe(false);
    expect(ended.headline).toContain("the run ended as failed");
  });

  test("its result shows even when the journeys left none", () => {
    const report = journeyReport({
      firstRun: undefined,
      parts: undefined,
      secondRun: { status: "none" },
      localRuns: [localRunSuiteResult({ report: undefined, parts: undefined })],
      writes,
    });
    expect(report.passed).toBe(false);
    expect(report.headline).toContain("Local run suite: unknown");
    expect(report.summary).toContain("- Local run suite: unknown");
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
      localRuns: [passedSuite],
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
    attemptsOfParts(
      [
        { attempt: 3, response: { jobs: [job(1, "c"), job(2, "a")] } },
        { attempt: 1, response: { jobs: [job(1, "a"), job(2, "a")] } },
        { attempt: 2, response: { jobs: [job(1, "b")] } },
      ],
      PART_SUITES.journeys,
    ),
  ).toEqual([
    { part: 1, attempt: 3 },
    { part: 2, attempt: 1 },
  ]);
});

const reportOf = (value: unknown) =>
  journeyReport({
    firstRun: parseFirstRun(value),
    parts: onePart,
    secondRun: { status: "none" },
    localRuns: [passedSuite],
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
const partJobSchema = v.object({ name: v.string(), steps: stepsSchema });
const journeyPartSchema = v.object({ part: v.number(), select: v.string() });
const { jobs } = v.parse(
  v.object({
    jobs: v.object({
      journeys: v.object({
        ...partJobSchema.entries,
        strategy: v.object({
          matrix: v.object({ include: v.array(journeyPartSchema) }),
        }),
      }),
      "local-runs": v.object({
        name: v.string(),
        uses: v.string(),
        with: v.record(v.string(), v.string()),
      }),
      verdict: v.object({
        needs: v.array(v.string()),
        if: v.string(),
        steps: stepsSchema,
      }),
    }),
  }),
  readWorkflow("core-journeys.yml"),
);

const PART = `\${{ matrix.part }}`;
const ATTEMPT = `\${{ github.run_attempt }}`;
const PART_TWO = [{ part: 2, attempt: 1 }];

/** Part 2 of a suite as the verdict finds it, by the name of its job. */
const partsNamed = (
  name: string,
  suite: (typeof PART_SUITES)[keyof typeof PART_SUITES],
) =>
  attemptsOfParts(
    [
      {
        attempt: 1,
        response: { jobs: [{ name: name.replace(PART, "2"), started_at: "" }] },
      },
    ],
    suite,
  );

test("the workflow keeps every journey failure visible", () => {
  const { steps } = jobs.journeys;
  const first = steps.find(({ id }) => id === "first-run");
  expect(first?.["continue-on-error"]).toBeUndefined();
  expect(first?.run).toContain(`\${{ matrix.select }}`);
  // Parts that share a selection are its shards, each once and none missing.
  const parts = jobs.journeys.strategy.matrix.include;
  expect(parts.map(({ part }) => part)).toEqual(parts.map((_, at) => at + 1));
  const shards = new Map<string, string[]>();
  for (const { select } of parts) {
    const [projects = "", shard = "1/1"] = select.split(" --shard=");
    shards.set(projects, [...(shards.get(projects) ?? []), shard]);
  }
  for (const [projects, found] of shards) {
    expect(found, projects).toEqual(
      found.map((_, at) => `${String(at + 1)}/${String(found.length)}`),
    );
  }
  // The verdict finds a part by its job name, and its reports by attempt.
  expect(partsNamed(jobs.journeys.name, PART_SUITES.journeys)).toEqual(
    PART_TWO,
  );
  const uploads = steps.flatMap((step) => step.with?.name ?? []);
  expect(uploads).toEqual([
    `core-journeys-part-${PART}-attempt-${ATTEMPT}`,
    `core-journeys-second-run-part-${PART}-attempt-${ATTEMPT}`,
    `core-journeys-server-logs-${PART}-attempt-${ATTEMPT}`,
  ]);
  expect(steps.find(({ name }) => name === "Upload server logs")?.if).toContain(
    "failure()",
  );
  // The verdict also runs after a failed part.
  expect(jobs.verdict.needs).toEqual(["journeys", "local-runs"]);
  expect(jobs.verdict.if).toContain("!cancelled()");
});

test("the night runs the local run suite itself and finds its reports", () => {
  const call = jobs["local-runs"];
  expect(call.uses).toBe("./.github/workflows/local-run-e2e.yml");
  expect(call.with).toEqual({ set: "full" });
  const { jobs: called } = v.parse(
    v.object({ jobs: v.object({ "local-runs": partJobSchema }) }),
    readWorkflow("local-run-e2e.yml"),
  );
  const suite = called["local-runs"];
  // GitHub names a called job after the job that calls it.
  expect(
    partsNamed(`${call.name} / ${suite.name}`, PART_SUITES.localRuns),
  ).toEqual(PART_TWO);
  expect(suite.steps.flatMap((step) => step.with?.name ?? [])).toContain(
    `${PART_SUITES.localRuns.artifact}-part-${PART}-attempt-${ATTEMPT}`,
  );
});

const SECOND_RUN_REPORTS = ".cache/core-journeys/reports/second-run";

test("only the first runs' reports are required for the verdict", () => {
  const { steps } = jobs.verdict;
  const reports = ["core-journeys-part-1-attempt-1"];
  const secondReports = ["core-journeys-second-run-part-1-attempt-1"];
  const localReports = ["local-run-part-1-attempt-1"];
  const downloads = steps.flatMap(({ id, run, ...step }) => {
    const patterns = [...run.matchAll(/--pattern '([^']+)'/gu)].flatMap(
      ([, pattern]) => pattern ?? [],
    );
    return patterns.length === 0
      ? []
      : [
          {
            id,
            optional: step["continue-on-error"] === true,
            matched: [
              ...reports,
              ...localReports,
              ...secondReports,
              "local-run-stand-in",
            ].filter((name) =>
              patterns.some((pattern) => new Bun.Glob(pattern).match(name)),
            ),
          },
        ];
  });
  expect(downloads).toEqual([
    {
      id: "first-reports",
      optional: false,
      matched: [...reports, ...localReports],
    },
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
            GITHUB_WORKSPACE: directory,
            LOCAL_RUN_VERDICT_FILE: path.join(directory, "local-runs.json"),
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
