// bun scripts/core-journeys.ts --verdict <file> --parts <file>
//   --local-runs <file> --commit <sha> --ref <ref> --today <YYYY-MM-DD>
//   [--second-run <file>]
//
// The one verdict of a core journeys run, from the merged first run of every
// part. The second run of a failed journey only names it flaky: it never turns
// a failure into a pass. A missing or incomplete verdict fails. Suites with a
// workflow of their own count with their result for the same commit.

import { panic, Result } from "better-result";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import { isBrowserWrite, writeDomain } from "../apps/web/e2e/core/evidence";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
  WORKFLOW_OUTCOME,
  type WorkflowTag,
} from "../apps/web/e2e/core/workflows";
import { openGaps } from "../apps/web/e2e/local-run/scenarios";
import {
  LOCAL_RUN_SUITE,
  localRunGapResult,
  type OwnSuiteResult,
  ownSuiteResult,
} from "./core-journeys-own-suites";
import { type JourneyPart, partsSchema } from "./core-journeys-parts";
import { writeCapabilities } from "./workflow-evidence";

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
  parts: readonly JourneyPart[] | undefined;
  secondRun: SecondRun;
  ownSuites: readonly OwnSuiteResult[];
  writes: readonly string[];
};

export const journeyReport = ({
  firstRun,
  parts,
  secondRun,
  ownSuites,
  writes,
}: JourneyReportOptions) => {
  if (!firstRun || !parts) {
    const headline = "No complete result: no journey is proven";
    return {
      passed: false,
      headline,
      summary: `## Core journeys\n\n${headline}\n`,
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
  for (const { name, passed, detail } of ownSuites) {
    if (!passed) {
      problems.push(`${name}: ${detail}`);
    }
  }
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
    "### Suites with their own workflow",
    "",
    ...(ownSuites.length === 0
      ? ["NOT COUNTED: they run for commits on main only"]
      : ownSuites.map(({ name, detail }) => `- ${name}: ${detail}`)),
    "",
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

export const parseParts = (value: unknown) => {
  const parsed = v.safeParse(partsSchema, value);
  return parsed.success && parsed.output.length > 0 ? parsed.output : undefined;
};

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      verdict: { type: "string" },
      parts: { type: "string" },
      "local-runs": { type: "string" },
      commit: { type: "string" },
      ref: { type: "string" },
      today: { type: "string" },
      "second-run": { type: "string" },
    },
  });
  const second = values["second-run"];
  const report = journeyReport({
    firstRun: parseFirstRun(
      valueOf(
        readJson(values.verdict ?? panic("--verdict <file> is required")),
      ),
    ),
    parts: parseParts(
      valueOf(readJson(values.parts ?? panic("--parts <file> is required"))),
    ),
    secondRun:
      second === undefined
        ? { status: "none" }
        : parseSecondRun(readJson(second)),
    // Only main's commits have runs of these suites.
    ownSuites:
      (values.ref ?? panic("--ref <ref> is required")) === "refs/heads/main"
        ? [
            ownSuiteResult({
              name: LOCAL_RUN_SUITE,
              runs: valueOf(
                readJson(
                  values["local-runs"] ??
                    panic("--local-runs <file> is required"),
                ),
              ),
              commit: values.commit ?? panic("--commit <sha> is required"),
            }),
            localRunGapResult(
              openGaps(),
              Temporal.PlainDate.from(
                values.today ?? panic("--today <YYYY-MM-DD> is required"),
              ),
            ),
          ]
        : [],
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
