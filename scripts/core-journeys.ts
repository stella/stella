// bun scripts/core-journeys.ts --verdict <file> --parts <file>
//   --local-runs <file> --today <YYYY-MM-DD> [--second-run <file>]
//
// The one verdict of a core journeys run, from the merged first run of every
// part. The second run of a failed journey only names it flaky: it never turns
// a failure into a pass. A missing or incomplete verdict fails. The chats on
// the member's own computer count with the reports of the same run.

import { panic, Result } from "better-result";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { pushEach } from "@stll/collections";

import { isBrowserWrite, writeDomain } from "../apps/web/e2e/core/evidence";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
  WORKFLOW_OUTCOME,
  type WorkflowTag,
} from "../apps/web/e2e/core/workflows";
import { openGaps } from "../apps/web/e2e/local-run/scenarios";
import { writeCapabilities } from "./capability-document";
import {
  localRunGapResult,
  type LocalRunResult,
  localRunSuiteResult,
} from "./core-journeys-local-runs";
import { partsSchema, type ReportPart } from "./core-journeys-parts";

/** The alert finds the journey names by this annotation title. */
export const ANNOTATION_TITLE = "Core journeys";

const root = nodePath.resolve(import.meta.dir, "..");
const tags = Object.values(CORE_WORKFLOW);

const verdictSchema = v.object({
  status: v.string(),
  verdicts: v.array(
    v.object({
      tag: v.picklist(tags),
      outcome: v.picklist(Object.values(WORKFLOW_OUTCOME)),
      failures: v.array(v.string()),
    }),
  ),
  unregistered: v.array(v.string()),
});

type FirstRun = v.InferOutput<typeof verdictSchema>;

type JsonFile =
  | { status: "missing" }
  | { status: "unreadable" }
  | { status: "read"; value: unknown };

const readJson = (file: string): JsonFile => {
  if (!existsSync(file)) {
    return { status: "missing" };
  }
  const parsed = Result.try((): unknown =>
    JSON.parse(readFileSync(file, "utf-8")),
  );
  return parsed.isErr()
    ? { status: "unreadable" }
    : { status: "read", value: parsed.value };
};

// Playwright's JSON report. Tags carry no "@" there.
type ReportSuite = {
  specs: {
    ok: boolean;
    tags: string[];
    tests: { results: { status: string }[] }[];
  }[];
  suites?: ReportSuite[] | undefined;
};
const suiteSchema: v.GenericSchema<ReportSuite> = v.object({
  specs: v.array(
    v.object({
      ok: v.boolean(),
      tags: v.array(v.string()),
      tests: v.array(
        v.object({ results: v.array(v.object({ status: v.string() })) }),
      ),
    }),
  ),
  suites: v.optional(v.array(v.lazy(() => suiteSchema))),
});
const reportSchema = v.object({ suites: v.array(suiteSchema) });

const specsOf = (suite: ReportSuite): ReportSuite["specs"] => [
  ...suite.specs,
  ...(suite.suites ?? []).flatMap(specsOf),
];

/** `ok` alone is also true for a skipped test. */
const ranAndPassed = ({ ok, tests }: ReportSuite["specs"][number]) =>
  ok &&
  tests.length > 0 &&
  tests.every(({ results }) => results.at(-1)?.status === "passed");

type SecondRun =
  | { status: "none" }
  | { status: "unreadable" }
  | { status: "read"; passed: ReadonlySet<string> };

/** The journeys that passed in the second run's Playwright JSON report. */
export const parseSecondRun = (file: JsonFile): SecondRun => {
  if (file.status !== "read") {
    return { status: file.status === "missing" ? "none" : "unreadable" };
  }
  const report = v.safeParse(reportSchema, file.value);
  if (!report.success) {
    return { status: "unreadable" };
  }
  const passed = report.output.suites
    .flatMap(specsOf)
    .filter(ranAndPassed)
    .flatMap((spec) => spec.tags.map((tag) => `@${tag.replace(/^@/u, "")}`));
  return { status: "read", passed: new Set(passed) };
};

export const parseFirstRun = (value: unknown) => {
  const parsed = v.safeParse(verdictSchema, value);
  if (!parsed.success) {
    return undefined;
  }
  const seen = parsed.output.verdicts.map(({ tag }) => tag);
  const complete =
    seen.length === tags.length && tags.every((tag) => seen.includes(tag));
  return complete ? parsed.output : undefined;
};

const journeyName = (tag: WorkflowTag) => tag.replace("@core-", "");

/** Capability domains with saved changes that no passed journey saves in. */
export const uncoveredDomains = (
  passed: readonly WorkflowTag[],
  writes: readonly string[],
) => {
  const covered = new Set<string | null>(
    passed.flatMap((tag) =>
      REQUIRED_EVIDENCE[tag].flatMap((kind) =>
        isBrowserWrite(kind) ? [writeDomain(kind)] : [],
      ),
    ),
  );
  const domains = new Set(
    writes.map((id) => id.split(".").at(0) ?? panic("Empty capability id")),
  );
  return [...domains].filter((domain) => !covered.has(domain)).toSorted();
};

type JourneyReportOptions = {
  firstRun: FirstRun | undefined;
  parts: readonly ReportPart[] | undefined;
  secondRun: SecondRun;
  localRuns: readonly LocalRunResult[];
  writes: readonly string[];
};

export const journeyReport = ({
  firstRun,
  parts,
  secondRun,
  localRuns,
  writes,
}: JourneyReportOptions) => {
  const localRunProblems = localRuns.flatMap(
    ({ name, passed, detail, lines }) =>
      passed ? [] : [`${name}: ${[detail, ...lines].join("; ")}`],
  );
  const localRunSection = [
    "### Chats on the member's computer",
    "",
    ...localRuns.flatMap(({ name, detail, lines }) => [
      `- ${name}: ${detail}`,
      ...lines.map((line) => `  - ${line}`),
    ]),
    "",
  ];
  if (!firstRun || !parts || parts.length === 0) {
    const headline = [
      "No complete result: no journey is proven",
      ...localRunProblems,
    ].join(". ");
    return {
      passed: false,
      headline,
      summary: ["## Core journeys", "", headline, "", ...localRunSection].join(
        "\n",
      ),
    };
  }
  const rows = firstRun.verdicts.map(({ tag, outcome, failures }) => ({
    tag,
    result:
      outcome === WORKFLOW_OUTCOME.failed &&
      secondRun.status === "read" &&
      secondRun.passed.has(tag)
        ? "flaky"
        : outcome,
    failures,
  }));
  const named = (result: string, label: string) => {
    const names = rows
      .filter((row) => row.result === result)
      .map(({ tag }) => journeyName(tag));
    return names.length === 0 ? [] : [`${label}: ${names.join(", ")}`];
  };
  const problems = [
    ...named(WORKFLOW_OUTCOME.failed, "Failed"),
    ...named("flaky", "Flaky"),
    ...named(WORKFLOW_OUTCOME.notRun, "Not run"),
    ...(firstRun.unregistered.length === 0
      ? []
      : [`Unregistered tests: ${String(firstRun.unregistered.length)}`]),
    ...parts
      .filter(({ report }) => report === "missing")
      .map(
        ({ part, attempt }) =>
          `Part ${String(part)} left no report in attempt ${String(attempt)}`,
      ),
  ];
  // An error outside a journey, such as in teardown, still fails the run.
  if (problems.length === 0 && firstRun.status !== "passed") {
    problems.push(`The run ended as ${firstRun.status}`);
  }
  pushEach(problems, localRunProblems);
  const passed = rows.flatMap((row) =>
    row.result === WORKFLOW_OUTCOME.passed ? [row.tag] : [],
  );
  const uncovered = uncoveredDomains(passed, writes);
  const headline =
    problems.length === 0
      ? `All ${String(rows.length)} journeys passed`
      : problems.join(". ");
  const summary = [
    "## Core journeys",
    "",
    headline,
    "",
    `Reports: ${parts
      .map(
        ({ part, attempt }) =>
          `part ${String(part)} from attempt ${String(attempt)}`,
      )
      .join(", ")}`,
    "",
    ...(secondRun.status === "unreadable"
      ? ["The second run could not be read, so no journey is named flaky.", ""]
      : []),
    ...firstRun.unregistered.map((test) => `- ${test}`),
    "",
    "| Journey | Result | Reason |",
    "| --- | --- | --- |",
    ...rows.map(
      ({ tag, result, failures }) =>
        `| ${journeyName(tag)} | ${result} | ${failures.join("; ")} |`,
    ),
    "",
    ...localRunSection,
    `### NOT COVERED (${String(uncovered.length)})`,
    "",
    "Capability domains with saved changes that no passed journey saves in:",
    "",
    uncovered.join(", ") || "none",
    "",
  ].join("\n");
  return { passed: problems.length === 0, headline, summary };
};

const valueOf = (file: JsonFile) =>
  file.status === "read" ? file.value : undefined;

const parseParts = (value: unknown) => {
  const parsed = v.safeParse(partsSchema, value);
  return parsed.success ? parsed.output : undefined;
};

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      verdict: { type: "string" },
      parts: { type: "string" },
      "local-runs": { type: "string" },
      today: { type: "string" },
      "second-run": { type: "string" },
    },
  });
  const second = values["second-run"];
  const parts = parseParts(
    valueOf(readJson(values.parts ?? panic("--parts <file> is required"))),
  );
  const report = journeyReport({
    firstRun: parseFirstRun(
      valueOf(
        readJson(values.verdict ?? panic("--verdict <file> is required")),
      ),
    ),
    parts: parts?.journeys,
    secondRun:
      second === undefined
        ? { status: "none" }
        : parseSecondRun(readJson(second)),
    localRuns: [
      localRunSuiteResult({
        report: valueOf(
          readJson(
            values["local-runs"] ?? panic("--local-runs <file> is required"),
          ),
        ),
        parts: parts?.localRuns,
      }),
      localRunGapResult(
        openGaps(),
        values.today ?? panic("--today <YYYY-MM-DD> is required"),
      ),
    ],
    writes: writeCapabilities(
      readFileSync(nodePath.join(root, "docs/capability-coverage.md"), "utf-8"),
    ),
  });
  const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryFile) {
    appendFileSync(summaryFile, report.summary);
  }
  process.stdout.write(`${report.summary}\n`);
  if (!report.passed) {
    process.stdout.write(
      `::error title=${ANNOTATION_TITLE}::${report.headline}\n`,
    );
    process.exitCode = 1;
  }
}
