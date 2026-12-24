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

import { EVIDENCE_ANNOTATION } from "../apps/web/e2e/core/evidence";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
  type WorkflowTag,
} from "../apps/web/e2e/core/workflows";
import { ANNOTATION_TITLE } from "./core-journeys";
import { compareCodeUnit } from "./e2e-spec-shards-core";

const root = path.resolve(import.meta.dir, "..");
const web = path.join(root, "apps/web");
const tags = Object.values(CORE_WORKFLOW);

// What a journey of the fixture suite does instead of passing with evidence.
const FAULT = {
  fails: "fails",
  noEvidence: "no-evidence",
  skips: "skips",
} as const;
type Faults = Partial<Record<WorkflowTag, (typeof FAULT)[keyof typeof FAULT]>>;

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

type PartOptions = { name: string; select: string; faults?: Faults };

type PartReports = { first?: string; second?: string };

/** The parts that ran in one attempt, with the reports they uploaded. */
type Attempt = Record<number, PartReports>;

/**
 * A directory with the fixture suite, for one test case only: the reports,
 * faults and spec files of a case never reach another one.
 */
const journeyCase = () => {
  const directory = mkdtempSync(path.join(tmpdir(), "core-journeys-"));
  symlinkSync(
    path.join(web, "node_modules"),
    path.join(directory, "node_modules"),
  );
  writeFileSync(path.join(directory, "package.json"), '{"type":"module"}');
  writeFileSync(
    path.join(directory, "playwright.config.ts"),
    `import { defineConfig } from "@playwright/test";
export default defineConfig({ testDir: ".", fullyParallel: true, workers: 1, retries: 0 });`,
  );
  writeFileSync(
    path.join(directory, "journeys.spec.ts"),
    `import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
const evidence = ${JSON.stringify(REQUIRED_EVIDENCE)};
const faults = JSON.parse(readFileSync(new URL("faults.json", import.meta.url), "utf-8"));
for (const [tag, kinds] of Object.entries(evidence)) {
  test("journey " + tag.slice(1), { tag }, ({}, info) => {
    test.skip(faults[tag] === "${FAULT.skips}");
    if (faults[tag] !== "${FAULT.noEvidence}") {
      for (const description of kinds) {
        info.annotations.push({ type: "${EVIDENCE_ANNOTATION}", description });
      }
    }
    expect(faults[tag]).not.toBe("${FAULT.fails}");
  });
}`,
  );

  /** One part, run by Playwright itself; returns its blob report. */
  const runPart = ({ name, select, faults = {} }: PartOptions) => {
    writeFileSync(path.join(directory, "faults.json"), JSON.stringify(faults));
    const result = run(
      [
        process.execPath,
        "--bun",
        path.join(web, "node_modules/.bin/playwright"),
        "test",
        select,
        "--reporter=blob",
      ],
      directory,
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
  const judge = (name: string, attempts: readonly Attempt[]) => {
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
    const commit = "a".repeat(40);
    const localRuns = path.join(base, "local-runs.json");
    writeFileSync(
      localRuns,
      JSON.stringify({
        workflow_runs: [
          {
            run_number: 1,
            event: "push",
            head_branch: "main",
            head_sha: commit,
            status: "completed",
            conclusion: "success",
            html_url: "https://example.test/runs/1",
          },
        ],
      }),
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
          "--commit",
          commit,
          "--ref",
          "refs/heads/main",
          // Before any gap's last day, so the clock never decides this test.
          "--today",
          "2026-12-24",
        ],
        root,
        {},
      );
    return { merge, report: reportNow(), reportNow, secondRun };
  };

  return {
    directory,
    runPart,
    judge,
    [Symbol.dispose]: () => rmSync(directory, { force: true, recursive: true }),
  };
};

const nameOf = (tag: string) => tag.replace("@core-", "");

// timeout: starts Playwright several times; the limit only catches a hang.
test("real part reports keep evidence, completeness and the second run through the merge", () => {
  using fixture = journeyCase();
  const { runPart, judge } = fixture;
  const [broken, flaky, unproven, skipped] = tags;
  if (!broken || !flaky || !unproven || !skipped) {
    panic("The first part needs four journeys");
  }
  const one = runPart({
    name: "part-1",
    select: "--shard=1/2",
    faults: {
      [broken]: FAULT.fails,
      [flaky]: FAULT.fails,
      [unproven]: FAULT.noEvidence,
      [skipped]: FAULT.fails,
    },
  });
  expect(one.exitCode, one.output).toBe(1);
  // Only the failed journeys run again: one passes, one is skipped.
  const second = runPart({
    name: "second-run-1",
    select: "--last-failed",
    faults: { [broken]: FAULT.fails, [skipped]: FAULT.skips },
  });
  const two = runPart({ name: "part-2", select: "--shard=2/2" });
  const again = runPart({ name: "part-1-again", select: "--shard=1/2" });
  expect(two.exitCode, two.output).toBe(0);
  expect(again.exitCode, again.output).toBe(0);
  const firstAttempt = {
    1: { first: one.file, second: second.file },
    2: { first: two.file },
  };

  const red = judge("red", [firstAttempt]);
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

  const green = judge("green", [firstAttempt, { 1: { first: again.file } }]);
  expect(green.merge.exitCode, green.merge.output).toBe(0);
  expect(green.report.exitCode, green.report.output).toBe(0);
  expect(green.report.output).toContain(
    `All ${String(tags.length)} journeys passed`,
  );
  expect(green.report.output).toContain("### NOT COVERED");
  expect(green.report.output).not.toContain("::error");

  // The part that ran is green on its own; only the merge sees the gap.
  const partial = judge("partial", [{ 1: {}, 2: { first: two.file } }]);
  expect(partial.report.exitCode).toBe(1);
  expect(partial.report.output).toContain(
    `::error title=${ANNOTATION_TITLE}::Not run: `,
  );

  const none = judge("none", [{ 1: {}, 2: {} }]);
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
  const { report } = judge("real", [{ 1: { first: blob } }]);
  expect(report.exitCode).toBe(1);
  expect(report.output).toContain(
    `Unregistered tests: ${String(cases.length)}`,
  );
  for (const [title] of cases) {
    expect(report.output).toContain(`registered workflow for "${title}"`);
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
    ]);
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
