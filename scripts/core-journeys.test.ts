import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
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

let directory = "";
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "core-journeys-"));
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
const evidence = ${JSON.stringify(REQUIRED_EVIDENCE)};
const faults = JSON.parse(process.env.FAULTS ?? "{}");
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
});
afterAll(() => rmSync(directory, { force: true, recursive: true }));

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

/** One part, run by Playwright itself; returns its blob report. */
const runPart = ({ name, select, faults = {} }: PartOptions) => {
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
      FAULTS: JSON.stringify(faults),
      PLAYWRIGHT_BLOB_OUTPUT_FILE: path.join(directory, "blobs", `${name}.zip`),
    },
  );
  return {
    exitCode: result.exitCode,
    file: path.join(directory, "blobs", `${name}.zip`),
    output: result.output,
  };
};

/**
 * Merges and reports with the commands the workflow runs. Playwright's merge
 * exits 0 whatever its reporters say, so only the report carries the verdict.
 */
const judge = (name: string, first: string[], second: string[] = []) => {
  const place = (folder: string, files: string[]) => {
    const target = path.join(directory, name, folder);
    mkdirSync(target, { recursive: true });
    for (const file of files) {
      copyFileSync(file, path.join(target, path.basename(file)));
    }
    return target;
  };
  const verdict = path.join(directory, name, "verdict.json");
  const secondRun = path.join(directory, name, "second-run.json");
  const env = {
    CORE_VERDICT_FILE: verdict,
    PLAYWRIGHT_HTML_OUTPUT_DIR: path.join(directory, name, "html"),
  };
  const merge = run(
    [process.execPath, "run", "report:e2e:core", place("first", first)],
    web,
    env,
  );
  if (second.length > 0) {
    run(
      [
        process.execPath,
        "run",
        "report:e2e:core:second-run",
        place("second", second),
      ],
      web,
      { PLAYWRIGHT_JSON_OUTPUT_FILE: secondRun },
    );
  }
  const report = run(
    [
      process.execPath,
      "scripts/core-journeys.ts",
      "--verdict",
      verdict,
      "--second-run",
      secondRun,
    ],
    root,
    {},
  );
  return { merge, report };
};

const nameOf = (tag: string) => tag.replace("@core-", "");

// timeout: starts Playwright several times; the limit only catches a hang.
test("evidence and completeness survive the merge of two parts, and a missing part is red", () => {
  const one = runPart({ name: "part-1", select: "--shard=1/2" });
  const two = runPart({ name: "part-2", select: "--shard=2/2" });
  expect(one.exitCode, one.output).toBe(0);
  expect(two.exitCode, two.output).toBe(0);

  const complete = judge("complete", [one.file, two.file]);
  expect(complete.merge.exitCode, complete.merge.output).toBe(0);
  expect(complete.report.exitCode, complete.report.output).toBe(0);
  expect(complete.report.output).toContain(
    `All ${String(tags.length)} journeys passed`,
  );
  expect(complete.report.output).toContain("### NOT COVERED");
  expect(complete.report.output).not.toContain("::error");

  // The part that ran is green on its own; only the merge sees the gap.
  const partial = judge("partial", [two.file]);
  expect(partial.report.exitCode).toBe(1);
  expect(partial.report.output).toContain(
    `::error title=${ANNOTATION_TITLE}::Not run: `,
  );

  const none = judge("none", []);
  expect(none.report.exitCode).toBe(1);
  expect(none.report.output).toContain("No complete result");
}, 120_000);

// timeout: starts Playwright several times; the limit only catches a hang.
test("a second run names a journey flaky and never makes the night green", () => {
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
  const { report } = judge("flaky", [first.file], [second.file]);
  expect(report.exitCode).toBe(1);
  expect(report.output).toContain(
    `::error title=${ANNOTATION_TITLE}::Failed: ${nameOf(broken)}, ${nameOf(unproven)}. Flaky: ${nameOf(flaky)}\n`,
  );

  // Even with every failure passing the second time, the night stays red.
  const recovered = runPart({ name: "recovered", select: "--last-failed" });
  expect(recovered.exitCode, recovered.output).toBe(0);
  const flakyOnly = judge("flaky-only", [first.file], [recovered.file]);
  expect(flakyOnly.report.exitCode).toBe(1);
  expect(flakyOnly.report.output).toContain(`Flaky: `);
}, 120_000);

const passing = {
  status: "passed",
  unregistered: [],
  verdicts: tags.map((tag) => ({ tag, outcome: "passed", failures: [] })),
};
const reportOf = (value: unknown) =>
  journeyReport({
    firstRun: parseFirstRun(value),
    secondRunPassed: new Set(),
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
          steps: v.array(
            v.looseObject({
              id: v.optional(v.string()),
              run: v.optional(v.string(), ""),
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
  // The verdict also runs after a failed part.
  expect(jobs.verdict.needs).toBe("journeys");
  expect(jobs.verdict.if).toContain("!cancelled()");
});
