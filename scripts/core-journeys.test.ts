import { panic } from "better-result";
import { expect, test } from "bun:test";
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

import {
  EVIDENCE_ANNOTATION,
  WRITE_DOMAIN,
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
};

/** The suite of one file in Playwright's JSON report, with a nested group. */
const secondRunSuite = ({ passed, failed = [] }: SecondRunResults) => {
  const specs = (journeys: readonly WorkflowTag[], ok: boolean) =>
    journeys.map((tag) => ({ ok, tags: [tag.slice(1)] }));
  return {
    specs: specs(failed, false),
    suites: [{ specs: specs(passed, true) }],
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
        const artifact = `core-journeys-part-${part}-attempt-${String(attempt)}`;
        upload(artifact, first);
        upload(`${artifact}-second-run`, second && secondRunSuite(second));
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

test("a second run names a journey flaky and never makes the night green", () => {
  const first = partRuns(1, bothFailed);
  const one = judge([
    { 1: { first, second: { passed: [flaky], failed: [broken] } }, 2: green },
  ]);
  expect(one.passed).toBe(false);
  expect(one.headline).toBe(
    `Failed: ${nameOf(broken)}. Flaky: ${nameOf(flaky)}`,
  );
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
  for (const domain of Object.values(WRITE_DOMAIN)) {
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

test("the workflow keeps every journey failure visible", () => {
  const { jobs } = v.parse(
    v.object({
      jobs: v.object({
        journeys: v.object({
          name: v.string(),
          steps: v.array(
            v.looseObject({
              id: v.optional(v.string()),
              name: v.optional(v.string()),
              if: v.optional(v.string()),
              run: v.optional(v.string(), ""),
              with: v.optional(v.looseObject({ name: v.optional(v.string()) })),
              "continue-on-error": v.optional(v.unknown()),
            }),
          ),
        }),
        verdict: v.object({ needs: v.string(), if: v.string() }),
      }),
    }),
    Bun.YAML.parse(workflow),
  );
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
    `core-journeys-part-${part}-attempt-${attempt}-second-run`,
    `core-journeys-server-logs-${part}-attempt-${attempt}`,
  ]);
  expect(steps.find(({ name }) => name === "Upload server logs")?.if).toContain(
    "failure()",
  );
  // The verdict also runs after a failed part.
  expect(jobs.verdict.needs).toBe("journeys");
  expect(jobs.verdict.if).toContain("!cancelled()");
});
