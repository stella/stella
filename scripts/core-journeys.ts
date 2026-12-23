// bun scripts/core-journeys.ts --verdict <file> [--second-run <file>]
//
// The one verdict of a core journeys run, from the merged first run of every
// part. The second run of a failed journey only names it flaky: it never turns
// a failure into a pass. A missing or incomplete verdict fails.
import { panic } from "better-result";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { isBrowserWrite, WRITE_DOMAIN } from "../apps/web/e2e/core/evidence";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
  WORKFLOW_OUTCOME,
  type WorkflowTag,
} from "../apps/web/e2e/core/workflows";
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

// Playwright's JSON report. Tags carry no "@" there.
type ReportSuite = {
  specs: { ok: boolean; tags: string[] }[];
  suites?: ReportSuite[] | undefined;
};
const suiteSchema: v.GenericSchema<ReportSuite> = v.object({
  specs: v.array(v.object({ ok: v.boolean(), tags: v.array(v.string()) })),
  suites: v.optional(v.array(v.lazy(() => suiteSchema))),
});
const reportSchema = v.object({ suites: v.array(suiteSchema) });

const specsOf = (suite: ReportSuite): ReportSuite["specs"] => [
  ...suite.specs,
  ...(suite.suites ?? []).flatMap(specsOf),
];

/** The journeys that passed in a Playwright JSON report. */
export const passedAgain = (report: unknown) => {
  const passed = v
    .parse(reportSchema, report)
    .suites.flatMap(specsOf)
    .filter(({ ok }) => ok)
    .flatMap((spec) => spec.tags.map((tag) => `@${tag.replace(/^@/u, "")}`));
  return new Set(passed);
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
        isBrowserWrite(kind) ? [WRITE_DOMAIN[kind]] : [],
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
  secondRunPassed: ReadonlySet<string>;
  writes: readonly string[];
};

export const journeyReport = ({
  firstRun,
  secondRunPassed,
  writes,
}: JourneyReportOptions) => {
  if (!firstRun) {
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
      outcome === WORKFLOW_OUTCOME.failed && secondRunPassed.has(tag)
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
  ];
  // An error outside a journey, such as in teardown, still fails the run.
  if (problems.length === 0 && firstRun.status !== "passed") {
    problems.push(`The run ended as ${firstRun.status}`);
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
    "| Journey | Result | Reason |",
    "| --- | --- | --- |",
    ...rows.map(
      ({ tag, result, failures }) =>
        `| ${journeyName(tag)} | ${result} | ${failures.join("; ")} |`,
    ),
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

const readJson = (file: string): unknown =>
  existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : undefined;

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      verdict: { type: "string" },
      "second-run": { type: "string" },
    },
  });
  const second = values["second-run"];
  const secondReport = second === undefined ? undefined : readJson(second);
  const report = journeyReport({
    firstRun: parseFirstRun(
      readJson(values.verdict ?? panic("--verdict <file> is required")),
    ),
    secondRunPassed:
      secondReport === undefined ? new Set() : passedAgain(secondReport),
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
