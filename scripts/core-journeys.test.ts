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
  EVIDENCE_ANNOTATION,
  WRITE_DOMAIN,
} from "../apps/web/e2e/core/evidence";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
  type WorkflowTag,
} from "../apps/web/e2e/core/workflows";
import {
  ANNOTATION_TITLE,
  journeyReport,
  parseFirstRun,
  uncoveredDomains,
} from "./core-journeys";
import { attemptsOfParts } from "./core-journeys-parts";
import { parseRegistry } from "./flaky-test-quarantine";
import { writeCapabilities } from "./workflow-evidence";

const root = path.resolve(import.meta.dir, "..");
const web = path.join(root, "apps/web");
const tags = Object.values(CORE_WORKFLOW);
const writes = writeCapabilities(
  readFileSync(path.join(root, "docs/capability-coverage.md"), "utf-8"),
);
const workflow = readFileSync(
  path.join(root, ".github/workflows/core-journeys.yml"),
  "utf-8",
);

// What a journey of the fixture suite does instead of passing with evidence.
const FAULT = { fails: "fails", noEvidence: "no-evidence" } as const;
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
        const artifact = `core-journeys-part-${part}-attempt-${String(attempt)}`;
        upload(artifact, first);
        upload(`${artifact}-second-run`, second);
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
test("evidence and completeness survive the merge of two parts, and a missing part is red", () => {
  using fixture = journeyCase();
  const { runPart, judge } = fixture;
  const one = runPart({ name: "part-1", select: "--shard=1/2" });
  const two = runPart({ name: "part-2", select: "--shard=2/2" });
  expect(one.exitCode, one.output).toBe(0);
  expect(two.exitCode, two.output).toBe(0);

  const complete = judge("complete", [
    { 1: { first: one.file }, 2: { first: two.file } },
  ]);
  expect(complete.merge.exitCode, complete.merge.output).toBe(0);
  expect(complete.report.exitCode, complete.report.output).toBe(0);
  expect(complete.report.output).toContain(
    `All ${String(tags.length)} journeys passed`,
  );
  expect(complete.report.output).toContain("### NOT COVERED");
  expect(complete.report.output).not.toContain("::error");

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
test("a second run names a journey flaky and never makes the night green", () => {
  using fixture = journeyCase();
  const { runPart, judge } = fixture;
  const flaky = CORE_WORKFLOW.close;
  const broken = CORE_WORKFLOW.rename;
  const unproven = CORE_WORKFLOW.chat;
  const first = runPart({
    name: "first-run",
    select: "--shard=1/1",
    faults: {
      [flaky]: FAULT.fails,
      [broken]: FAULT.fails,
      [unproven]: FAULT.noEvidence,
    },
  });
  expect(first.exitCode, first.output).toBe(1);
  // Only the failed journeys run again, and one passes this time.
  const second = runPart({
    name: "second-run",
    select: "--last-failed",
    faults: { [broken]: FAULT.fails },
  });
  const { report, reportNow, secondRun } = judge("flaky", [
    { 1: { first: first.file, second: second.file } },
  ]);
  expect(report.exitCode).toBe(1);
  expect(report.output).toContain(
    `::error title=${ANNOTATION_TITLE}::Failed: ${nameOf(broken)}, ${nameOf(unproven)}. Flaky: ${nameOf(flaky)}\n`,
  );

  // A second run that cannot be read costs only the flaky label.
  for (const content of ["{", "[]"]) {
    writeFileSync(secondRun, content);
    const unread = reportNow();
    expect(unread.exitCode).toBe(1);
    expect(unread.output).toContain(
      `::error title=${ANNOTATION_TITLE}::Failed: `,
    );
    expect(unread.output).toContain(nameOf(flaky));
    expect(unread.output).toContain("The second run could not be read");
  }

  // Even with every failure passing the second time, the night stays red.
  const recovered = runPart({ name: "recovered", select: "--last-failed" });
  expect(recovered.exitCode, recovered.output).toBe(0);
  const flakyOnly = judge("flaky-only", [
    { 1: { first: first.file, second: recovered.file } },
  ]);
  expect(flakyOnly.report.exitCode).toBe(1);
  expect(flakyOnly.report.output).toContain(`Flaky: `);
}, 120_000);

// timeout: starts Playwright several times; the limit only catches a hang.
test("each part counts with the newest attempt it ran in", () => {
  using fixture = journeyCase();
  const { runPart, judge } = fixture;
  const broken = tags.at(0) ?? panic("No journeys");
  const one = runPart({
    name: "rerun-1",
    select: "--shard=1/2",
    faults: { [broken]: FAULT.fails },
  });
  expect(one.exitCode, one.output).toBe(1);
  const second = runPart({ name: "rerun-second", select: "--last-failed" });
  const two = runPart({ name: "rerun-2", select: "--shard=2/2" });
  const again = runPart({ name: "rerun-3", select: "--shard=1/2" });
  const red = { first: one.file, second: second.file };
  const green = { first: two.file };

  // Only the failed part ran again; the green one stays at attempt 1.
  const fixed = judge("rerun-fixed", [
    { 1: red, 2: green },
    { 1: { first: again.file } },
  ]);
  expect(fixed.report.exitCode, fixed.report.output).toBe(0);
  expect(fixed.report.output).toContain(
    "Reports: part 1 from attempt 2, part 2 from attempt 1",
  );

  // A second run belongs to its own attempt only.
  const stillRed = judge("rerun-red", [
    { 1: red, 2: green },
    { 1: { first: one.file } },
  ]);
  expect(stillRed.report.exitCode).toBe(1);
  expect(stillRed.report.output).toContain(`::Failed: ${nameOf(broken)}\n`);

  // An earlier green report never stands in for a newer attempt.
  const silent = judge("rerun-silent", [
    { 1: { first: again.file }, 2: green },
    { 1: { second: second.file } },
  ]);
  expect(silent.report.exitCode).toBe(1);
  expect(silent.report.output).toContain("Part 1 left no report in attempt 2");
}, 120_000);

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

const passing = {
  status: "passed",
  unregistered: [],
  verdicts: tags.map((tag) => ({ tag, outcome: "passed", failures: [] })),
};
const reportOf = (value: unknown) =>
  journeyReport({
    firstRun: parseFirstRun(value),
    parts: [{ part: 1, attempt: 1, report: "present" }],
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
