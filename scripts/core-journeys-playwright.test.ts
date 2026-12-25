// Starts Playwright itself with the commands core-journeys.yml runs. The rules
// that decide a verdict are in core-journeys.test.ts, on data.
import { panic } from "better-result";
import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  CORE_WORKFLOW,
  requiredAnnotations,
  type WorkflowTag,
} from "../apps/web/e2e/core/workflows";
import {
  evidenceNote,
  type ExpectedTest,
  expectedTests,
  harnessTag,
  LOCAL_RUN_EVIDENCE_ANNOTATION,
} from "../apps/web/e2e/local-run/scenarios";
import { ANNOTATION_TITLE } from "./core-journeys";
import { compareCodeUnit } from "./e2e-spec-shards-core";

const root = path.resolve(import.meta.dir, "..");
const web = path.join(root, "apps/web");
const tags = Object.values(CORE_WORKFLOW);

// What a test of a fixture suite does instead of passing with evidence.
const FAULT = {
  fails: "fails",
  failsOnce: "fails-once",
  noEvidence: "no-evidence",
  skips: "skips",
} as const;
type Fault = (typeof FAULT)[keyof typeof FAULT];
/** By the title of the test. */
type Faults = Readonly<Record<string, Fault>>;

// Without the "@": Playwright reads a tag in a title as one more tag.
const journeyTitle = (tag: WorkflowTag) => `journey ${tag.slice(1)}`;
const scenarioTitle = ({
  tag,
  harness,
}: Pick<ExpectedTest, "tag" | "harness">) => `${tag.slice(1)} on ${harness}`;

/** The two suites of a night, as Playwright and the verdict see them. */
const SUITES = {
  journeys: tags.map((tag) => ({
    title: journeyTitle(tag),
    tag: [tag],
    annotations: requiredAnnotations(tag),
  })),
  localRuns: expectedTests().map(({ tag, harness, evidence }) => ({
    title: scenarioTitle({ tag, harness }),
    tag: [tag, harnessTag(harness)],
    annotations: evidence.map((kind) => ({
      type: LOCAL_RUN_EVIDENCE_ANNOTATION,
      description: evidenceNote(harness, kind),
    })),
  })),
} as const;
type Suite = keyof typeof SUITES;

const run = (command: string[], cwd: string, env: Record<string, string>) => {
  const result = Bun.spawnSync(command, {
    cwd,
    env: { ...process.env, CI: "1", GITHUB_STEP_SUMMARY: "", ...env },
  });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
};

type PartOptions = {
  suite?: Suite;
  name: string;
  select: readonly string[];
  faults?: Faults;
};

type PartReports = { first?: string; second?: string };

/** The parts that ran in one attempt, with the reports they uploaded. */
type Attempt = Record<number, PartReports>;
/** The local run suite's parts of the night's only attempt. */
type LocalParts = Record<number, string | undefined>;

/**
 * A directory with the fixture suites, for one test case only: the reports,
 * faults and spec files of a case never reach another one.
 */
const journeyCase = () => {
  const directory = mkdtempSync(path.join(tmpdir(), "core-journeys-"));
  symlinkSync(
    path.join(web, "node_modules"),
    path.join(directory, "node_modules"),
  );
  writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
  for (const [suite, tests] of Object.entries(SUITES)) {
    const folder = path.join(directory, suite);
    mkdirSync(folder);
    writeFileSync(
      path.join(folder, "playwright.config.ts"),
      `import { defineConfig } from "@playwright/test";
export default defineConfig({ testDir: ".", fullyParallel: true, workers: 1, retries: 0 });`,
    );
    writeFileSync(
      path.join(folder, "suite.spec.ts"),
      `import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
const faults = JSON.parse(readFileSync(new URL("../faults.json", import.meta.url), "utf-8"));
for (const { title, tag, annotations } of ${JSON.stringify(tests)}) {
  test(title, { tag }, ({}, info) => {
    test.skip(faults[title] === "${FAULT.skips}");
    if (faults[title] !== "${FAULT.noEvidence}") {
      info.annotations.push(...annotations);
    }
    expect(faults[title]).not.toBe("${FAULT.fails}");
    expect(info.retry === 0 && faults[title] === "${FAULT.failsOnce}").toBe(false);
  });
}`,
    );
  }

  /** One part, run by Playwright itself; returns its blob report. */
  const runPart = ({
    suite = "journeys",
    name,
    select,
    faults = {},
  }: PartOptions) => {
    writeFileSync(path.join(directory, "faults.json"), JSON.stringify(faults));
    const result = run(
      [
        process.execPath,
        "--bun",
        path.join(web, "node_modules/.bin/playwright"),
        "test",
        ...select,
        "--reporter=blob",
      ],
      path.join(directory, suite),
      {
        PLAYWRIGHT_BLOB_OUTPUT_FILE: path.join(
          directory,
          "blobs",
          `${name}.zip`,
        ),
      },
    );
    return {
      exitCode: result.exitCode,
      file: path.join(directory, "blobs", `${name}.zip`),
      output: result.output,
    };
  };

  /**
   * Selects, merges and reports with the commands the workflow runs. Playwright's
   * merge exits 0 whatever its reporters say, so only the report carries the
   * verdict.
   */
  const judge = (
    name: string,
    attempts: readonly Attempt[],
    localParts: LocalParts,
  ) => {
    const base = path.join(directory, name);
    const jobs = path.join(base, "jobs");
    const artifacts = path.join(base, "artifacts");
    const reports = path.join(base, "reports");
    mkdirSync(jobs, { recursive: true });
    mkdirSync(artifacts, { recursive: true });
    const upload = (artifact: string, file: string | undefined) => {
      if (file !== undefined) {
        const target = path.join(artifacts, artifact);
        mkdirSync(target);
        copyFileSync(file, path.join(target, path.basename(file)));
      }
    };
    // GitHub lists a job that did not run again with its original start time.
    const listed = new Map<string, string>();
    for (const [part, file] of Object.entries(localParts)) {
      listed.set(
        `Local runs / Chats on the member's computer (part ${part})`,
        "2026-12-01T03:27:00Z",
      );
      upload(`local-run-part-${part}-attempt-1`, file);
    }
    for (const [index, parts] of attempts.entries()) {
      const attempt = index + 1;
      for (const [part, { first, second }] of Object.entries(parts)) {
        listed.set(
          `Journeys (part ${part})`,
          `2026-12-0${String(attempt)}T03:27:00Z`,
        );
        const report = `part-${part}-attempt-${String(attempt)}`;
        upload(`core-journeys-${report}`, first);
        upload(`core-journeys-second-run-${report}`, second);
      }
      writeFileSync(
        path.join(jobs, `${String(attempt)}.json`),
        JSON.stringify({
          jobs: [
            ...[...listed].map(([job, startedAt]) => ({
              name: job,
              started_at: startedAt,
            })),
            { name: "Verdict", started_at: null },
          ],
        }),
      );
    }
    const selected = run(
      [
        process.execPath,
        "scripts/core-journeys-parts.ts",
        "--jobs",
        jobs,
        "--artifacts",
        artifacts,
        "--out",
        reports,
      ],
      root,
      {},
    );
    expect(selected.exitCode, selected.output).toBe(0);
    const verdict = path.join(base, "verdict.json");
    const secondRun = path.join(base, "second-run.json");
    const merge = run(
      [
        process.execPath,
        "run",
        "report:e2e:core",
        path.join(reports, "first-run"),
      ],
      web,
      {
        CORE_VERDICT_FILE: verdict,
        PLAYWRIGHT_HTML_OUTPUT_DIR: path.join(base, "html"),
      },
    );
    const secondReports = path.join(reports, "second-run");
    if (existsSync(secondReports) && readdirSync(secondReports).length > 0) {
      run(
        [process.execPath, "run", "report:e2e:core:second-run", secondReports],
        web,
        { PLAYWRIGHT_JSON_OUTPUT_FILE: secondRun },
      );
    }
    const localRuns = path.join(base, "local-runs.json");
    run(
      [
        process.execPath,
        "run",
        "report:e2e:local-run",
        path.join(reports, "local-runs"),
      ],
      web,
      { LOCAL_RUN_VERDICT_FILE: localRuns },
    );
    const reportNow = () =>
      run(
        [
          process.execPath,
          "scripts/core-journeys.ts",
          "--verdict",
          verdict,
          "--parts",
          path.join(reports, "parts.json"),
          "--second-run",
          secondRun,
          "--local-runs",
          localRuns,
          // Before any gap's last day, so the clock never decides this test.
          "--today",
          "2026-12-24",
        ],
        root,
        {},
      );
    return { merge, report: reportNow(), reportNow, secondRun };
  };

  /** The local run suite in one part, every scenario passed. */
  const passedLocalRuns = (): LocalParts => {
    const { exitCode, file, output } = runPart({
      suite: "localRuns",
      name: "local-passed",
      select: [],
    });
    expect(exitCode, output).toBe(0);
    return { 1: file };
  };

  return {
    directory,
    runPart,
    judge,
    passedLocalRuns,
    [Symbol.dispose]: () => rmSync(directory, { force: true, recursive: true }),
  };
};

const nameOf = (tag: string) => tag.replace("@core-", "");

// timeout: starts Playwright several times; the limit only catches a hang.
test("real part reports keep evidence, completeness and the second run through the merge", () => {
  using fixture = journeyCase();
  const { runPart, judge } = fixture;
  const localRuns = fixture.passedLocalRuns();
  const [broken, flaky, unproven, skipped] = tags;
  if (!broken || !flaky || !unproven || !skipped) {
    panic("The first part needs four journeys");
  }
  const one = runPart({
    name: "part-1",
    select: ["--shard=1/2"],
    faults: {
      [journeyTitle(broken)]: FAULT.fails,
      [journeyTitle(flaky)]: FAULT.fails,
      [journeyTitle(unproven)]: FAULT.noEvidence,
      [journeyTitle(skipped)]: FAULT.fails,
    },
  });
  expect(one.exitCode, one.output).toBe(1);
  // Only the failed journeys run again: one passes, one is skipped.
  const second = runPart({
    name: "second-run-1",
    select: ["--last-failed"],
    faults: {
      [journeyTitle(broken)]: FAULT.fails,
      [journeyTitle(skipped)]: FAULT.skips,
    },
  });
  const two = runPart({ name: "part-2", select: ["--shard=2/2"] });
  const again = runPart({ name: "part-1-again", select: ["--shard=1/2"] });
  expect(two.exitCode, two.output).toBe(0);
  expect(again.exitCode, again.output).toBe(0);
  const firstAttempt = {
    1: { first: one.file, second: second.file },
    2: { first: two.file },
  };

  const red = judge("red", [firstAttempt], localRuns);
  expect(red.report.exitCode).toBe(1);
  expect(red.report.output).toContain(
    `::error title=${ANNOTATION_TITLE}::Failed: ${[broken, unproven, skipped].map(nameOf).join(", ")}. Flaky: ${nameOf(flaky)}\n`,
  );
  // A second run that cannot be read costs only the flaky label.
  writeFileSync(red.secondRun, "{");
  const unread = red.reportNow();
  expect(unread.exitCode).toBe(1);
  expect(unread.output).toContain(
    `::error title=${ANNOTATION_TITLE}::Failed: ${[broken, flaky, unproven, skipped].map(nameOf).join(", ")}\n`,
  );
  expect(unread.output).toContain("The second run could not be read");

  const green = judge(
    "green",
    [firstAttempt, { 1: { first: again.file } }],
    localRuns,
  );
  expect(green.merge.exitCode, green.merge.output).toBe(0);
  expect(green.report.exitCode, green.report.output).toBe(0);
  expect(green.report.output).toContain(
    `All ${String(tags.length)} journeys passed`,
  );
  expect(green.report.output).toContain("### NOT COVERED");
  expect(green.report.output).not.toContain("::error");

  // The part that ran is green on its own; only the merge sees the gap.
  const partial = judge(
    "partial",
    [{ 1: {}, 2: { first: two.file } }],
    localRuns,
  );
  expect(partial.report.exitCode).toBe(1);
  expect(partial.report.output).toContain(
    `::error title=${ANNOTATION_TITLE}::Not run: `,
  );

  const none = judge("none", [{ 1: {}, 2: {} }], localRuns);
  expect(none.report.exitCode).toBe(1);
  expect(none.report.output).toContain("No complete result");
}, 120_000);

// timeout: starts Playwright several times; the limit only catches a hang.
test("a journey file without one registered tag is red under the real config", () => {
  using fixture = journeyCase();
  const { directory, judge } = fixture;
  const folder = path.join(directory, "real");
  mkdirSync(path.join(folder, "core"), { recursive: true });
  mkdirSync(path.join(folder, "specs"));
  writeFileSync(
    path.join(folder, "playwright.config.ts"),
    `import core from ${JSON.stringify(path.join(web, "e2e/playwright.core.config.ts"))};
export default { ...core, testDir: ".", reporter: "list", globalTeardown: undefined };`,
  );
  const spec = (title: string, tag: string[]) =>
    `import { test } from "@playwright/test";
test(${JSON.stringify(title)}, { tag: ${JSON.stringify(tag)} }, () => {});`;
  writeFileSync(
    path.join(folder, "specs/regular.spec.ts"),
    spec("regular suite", []),
  );
  const cases = [
    ["untagged", []],
    ["mistyped", ["@cor-task-name"]],
    ["unknown", ["@core-unknown"]],
    ["doubled", [CORE_WORKFLOW.close, CORE_WORKFLOW.rename]],
  ] as const;
  for (const [title, tag] of cases) {
    writeFileSync(
      path.join(folder, `core/${title}.spec.ts`),
      spec(title, [...tag]),
    );
  }
  const blob = path.join(directory, "blobs", "real.zip");
  const real = run(
    [
      process.execPath,
      "--bun",
      path.join(web, "node_modules/.bin/playwright"),
      "test",
      "--config",
      path.join(folder, "playwright.config.ts"),
      "--reporter=blob",
    ],
    folder,
    { PLAYWRIGHT_BLOB_OUTPUT_FILE: blob },
  );
  expect(real.exitCode, real.output).toBe(0);
  const { report } = judge(
    "real",
    [{ 1: { first: blob } }],
    fixture.passedLocalRuns(),
  );
  expect(report.exitCode).toBe(1);
  expect(report.output).toContain(
    `Unregistered tests: ${String(cases.length)}`,
  );
  for (const [title] of cases) {
    expect(report.output).toContain(`registered workflow for "${title}"`);
  }
}, 120_000);

// timeout: starts Playwright several times; the limit only catches a hang.
test("real reports name each scenario on the member's computer that is not proven", () => {
  using fixture = journeyCase();
  const { runPart, judge } = fixture;
  const [skipped, retried, twice] = expectedTests();
  const inCloud = expectedTests().find(({ evidence }) => evidence.length > 0);
  if (!skipped || !retried || !twice || !inCloud) {
    panic("The local run suite needs four scenarios");
  }
  const journeys = runPart({ name: "journeys", select: [] });
  expect(journeys.exitCode, journeys.output).toBe(0);
  const night = (name: string, localParts: LocalParts) =>
    judge(name, [{ 1: { first: journeys.file } }], localParts).report;
  const part = (name: string, select: readonly string[], faults?: Faults) =>
    runPart({ suite: "localRuns", name, select, ...(faults && { faults }) });
  const total = String(expectedTests().length);

  const one = part("local-1", ["--shard=1/2"]);
  const two = part("local-2", ["--shard=2/2"]);
  const green = night("local-green", { 1: one.file, 2: two.file });
  expect(green.exitCode, green.output).toBe(0);
  expect(green.output).toContain(
    `- Local run suite: ${total} of ${total} scenarios passed`,
  );

  // Playwright ends each of these runs as passed.
  const quiet = part("local-quiet", ["--retries=1"], {
    [scenarioTitle(skipped)]: FAULT.skips,
    [scenarioTitle(retried)]: FAULT.failsOnce,
    [scenarioTitle(inCloud)]: FAULT.noEvidence,
  });
  expect(quiet.exitCode, quiet.output).toBe(0);
  const lineOf = (result: string, { tag, harness }: ExpectedTest) =>
    `  - ${result} · ${tag} · ${harness}`;
  const red = night("local-quiet", { 1: quiet.file });
  expect(red.exitCode).toBe(1);
  expect(red.output).toContain(`::error title=${ANNOTATION_TITLE}::Local run`);
  expect(red.output).toContain(lineOf("skipped", skipped));
  expect(red.output).toContain(lineOf("retried", retried));
  expect(red.output).toContain(`${lineOf("failed", inCloud)} · no agent-ran`);

  // Two parts that ran the same scenarios prove none of them.
  const again = part("local-again", []);
  const all = part("local-all", []);
  const doubled = night("local-doubled", { 1: all.file, 2: again.file });
  expect(doubled.exitCode).toBe(1);
  expect(doubled.output).toContain(`0 of ${total} scenarios passed`);

  const lost = night("local-lost", { 1: undefined, 2: two.file });
  expect(lost.exitCode).toBe(1);
  expect(lost.output).toContain("part 1 left no report in attempt 1");
  expect(lost.output).toContain(lineOf("missing", skipped));

  const cut = path.join(fixture.directory, "blobs", "local-cut.zip");
  writeFileSync(cut, "cut");
  for (const [name, localParts] of [
    ["local-cut", { 1: one.file, 2: cut }],
    ["local-none", { 1: undefined, 2: undefined }],
    ["local-never", {}],
  ] as const) {
    const unknown = night(name, localParts);
    expect(unknown.exitCode, name).toBe(1);
    expect(unknown.output).toContain(
      `::error title=${ANNOTATION_TITLE}::Local run suite: unknown, it left no complete report`,
    );
  }
}, 120_000);

const listedSuiteSchema: v.GenericSchema<ListedSuite> = v.object({
  specs: v.array(v.object({ tags: v.array(v.string()) })),
  suites: v.optional(v.array(v.lazy(() => listedSuiteSchema))),
});
type ListedSuite = {
  specs: { tags: string[] }[];
  suites?: ListedSuite[] | undefined;
};
const listingSchema = v.object({
  config: v.object({ projects: v.array(v.object({ name: v.string() })) }),
  errors: v.pipe(v.array(v.unknown()), v.length(0)),
  suites: v.array(listedSuiteSchema),
});
const listedTests = (suite: ListedSuite): string[][] => [
  ...suite.specs.map((spec) => spec.tags),
  ...(suite.suites ?? []).flatMap(listedTests),
];

/** The projects that the parts of core-journeys.yml select. */
const selectedProjects = () => {
  const { jobs } = v.parse(
    v.object({
      jobs: v.object({
        journeys: v.object({
          strategy: v.object({
            matrix: v.object({
              include: v.array(v.object({ select: v.string() })),
            }),
          }),
        }),
      }),
    }),
    Bun.YAML.parse(
      readFileSync(
        path.join(root, ".github/workflows/core-journeys.yml"),
        "utf-8",
      ),
    ),
  );
  return [
    ...new Set(
      jobs.journeys.strategy.matrix.include.flatMap(({ select }) =>
        [...select.matchAll(/--project=(\S+)/gu)].flatMap(
          ([, project]) => project ?? [],
        ),
      ),
    ),
  ].toSorted(compareCodeUnit);
};

// timeout: Playwright loads every web spec; the limit only catches a hang.
test("the nightly command runs each registered journey once and nothing else", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "core-journeys-"));
  try {
    const file = path.join(directory, "list.json");
    const listed = run(
      [
        process.execPath,
        "--bun",
        path.join(web, "node_modules/.bin/playwright"),
        "test",
        "--config",
        "e2e/playwright.core.config.ts",
        "--list",
        "--reporter=json",
      ],
      web,
      { PLAYWRIGHT_JSON_OUTPUT_FILE: file },
    );
    expect(listed.exitCode, listed.output).toBe(0);
    const { config, suites } = v.parse(
      listingSchema,
      JSON.parse(readFileSync(file, "utf-8")),
    );
    expect(config.projects.map(({ name }) => name)).toEqual([
      "chromium",
      "core",
      "core-flagged",
    ]);
    expect(selectedProjects(), "the parts run each project").toEqual(
      config.projects.map(({ name }) => name).toSorted(compareCodeUnit),
    );
    // One line per listed test with all its tags, which Playwright lists
    // without their "@".
    expect(
      suites
        .flatMap(listedTests)
        .map((testTags) => testTags.join(" "))
        .toSorted(compareCodeUnit),
    ).toEqual(tags.map((tag) => tag.slice(1)).toSorted(compareCodeUnit));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}, 120_000);
