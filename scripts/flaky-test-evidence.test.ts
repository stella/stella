import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import * as v from "valibot";

import { executeGate, hasFailedTests, selectTargets } from "./flake-gate";
import {
  EVIDENCE_ARTIFACTS,
  type EvidenceArtifact,
  FLAKE_REPORT_EVIDENCE,
  type FlakeReportFile,
  HISTORY_WINDOW_DAYS,
} from "./flaky-test-evidence";
import { buildHistory, collectEvidence, type Gh } from "./flaky-test-history";
import { testId } from "./flaky-test-quarantine";

const WORKFLOWS = path.join(import.meta.dir, "../.github/workflows");

const uploadSchema = v.object({
  name: v.string(),
  path: v.string(),
  "retention-days": v.optional(v.number()),
});
type Upload = v.InferOutput<typeof uploadSchema> & {
  readonly workflow: string;
};

const workflowSchema = v.object({
  jobs: v.record(
    v.string(),
    v.object({
      steps: v.optional(
        v.array(
          v.looseObject({
            uses: v.optional(v.string()),
            with: v.optional(v.unknown()),
          }),
        ),
        [],
      ),
    }),
  ),
});

/** The uploads of a workflow that name both an artifact and its files. */
const uploadsOf = (workflow: string, source: string): Upload[] =>
  Object.values(v.parse(workflowSchema, Bun.YAML.parse(source)).jobs).flatMap(
    ({ steps }) =>
      steps.flatMap((step) => {
        const inputs = v.safeParse(uploadSchema, step.with);
        return step.uses?.startsWith("actions/upload-artifact@") === true &&
          inputs.success
          ? [{ ...inputs.output, workflow }]
          : [];
      }),
  );

/** An expression in an artifact name stands for any value. */
const givesName = ({ name }: Upload, { artifact }: EvidenceArtifact) => {
  const [start = "", ...rest] = name.split(/\$\{\{.*?\}\}/u);
  const end = rest.at(-1);
  return end === undefined
    ? artifact === name
    : artifact.length > start.length + end.length &&
        artifact.startsWith(start) &&
        artifact.endsWith(end);
};

const holdsFile = ({ path: files }: Upload, { file }: EvidenceArtifact) =>
  files
    .split("\n")
    .some((line) =>
      file.startsWith(".")
        ? line.trim().includes("flaky-test-quarantine/") &&
          line.trim().endsWith(file)
        : path.posix.basename(line.trim()) === file,
    );

/** Other artifacts with a file of the same name, by the start of their own. */
const READ_ELSEWHERE = [
  // One failed test for scripts/ci/test-recurrence.sh, kept for a day.
  "ci-test-",
];

/** Where the uploads and what the history reads disagree. */
const disagreements = (uploads: readonly Upload[]): string[] => [
  ...EVIDENCE_ARTIFACTS.filter(
    (evidence) =>
      !uploads.some(
        (upload) =>
          upload.workflow === "ci.yml" &&
          givesName(upload, evidence) &&
          holdsFile(upload, evidence),
      ),
  ).map(({ artifact }) => `${artifact} is read and never uploaded`),
  ...uploads
    .filter(
      (upload) =>
        EVIDENCE_ARTIFACTS.some((evidence) => holdsFile(upload, evidence)) &&
        !READ_ELSEWHERE.some((prefix) => upload.name.startsWith(prefix)) &&
        !EVIDENCE_ARTIFACTS.some(
          (evidence) =>
            givesName(upload, evidence) && holdsFile(upload, evidence),
        ),
    )
    .map(({ name }) => `${name} is uploaded and never read`),
  ...uploads
    .filter(
      (upload) =>
        EVIDENCE_ARTIFACTS.some(
          (evidence) =>
            givesName(upload, evidence) && holdsFile(upload, evidence),
        ) && (upload["retention-days"] ?? 0) <= HISTORY_WINDOW_DAYS,
    )
    .map(({ name }) => `${name} expires inside the history window`),
];

describe("the artifacts of the flaky-test history", () => {
  const uploads = readdirSync(WORKFLOWS)
    .filter((file) => file.endsWith(".yml"))
    .flatMap((file) =>
      uploadsOf(file, readFileSync(path.join(WORKFLOWS, file), "utf-8")),
    );

  test("each one is uploaded under the name it is read by, and outlives the window", () => {
    expect(disagreements(uploads)).toEqual([]);
  });

  test("a missing upload, another name and a short retention are found", () => {
    const { artifact, file } = FLAKE_REPORT_EVIDENCE;
    const others = uploads.filter(({ name }) => name !== artifact);
    const upload = {
      name: artifact,
      path: file,
      "retention-days": HISTORY_WINDOW_DAYS + 1,
      workflow: "ci.yml",
    };
    expect(disagreements([...others, upload])).toEqual([]);
    expect(disagreements(others)).toEqual([
      `${artifact} is read and never uploaded`,
    ]);
    expect(disagreements([...others, { ...upload, name: "repeats" }])).toEqual([
      `${artifact} is read and never uploaded`,
      "repeats is uploaded and never read",
    ]);
    expect(
      disagreements([
        ...others,
        { ...upload, "retention-days": HISTORY_WINDOW_DAYS },
      ]),
    ).toEqual([`${artifact} expires inside the history window`]);
  });
});

const NOW = new Date("2026-10-16T06:00:00.000Z");
const RUN_AT = "2026-10-15T06:00:00.000Z";
const HEAD_SHA = "1".repeat(40);

/** GitHub with one CI run, whose only artifact is this report. */
const githubWith =
  (report: string): Gh =>
  async (args) => {
    if (args.at(0) === "run") {
      const dir = args.at(args.indexOf("--dir") + 1) ?? "";
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, FLAKE_REPORT_EVIDENCE.file), report);
      return await Promise.resolve(Result.ok(""));
    }
    const url = args.at(-1) ?? "";
    const isRun =
      url.includes("/workflows/ci.yml/runs") && url.includes("2026-10-15");
    const isReport = url.includes(`name=${FLAKE_REPORT_EVIDENCE.artifact}&`);
    const page = url.includes("/workflows/")
      ? {
          total_count: isRun ? 1 : 0,
          workflow_runs: isRun
            ? [
                {
                  id: 1,
                  head_sha: HEAD_SHA,
                  conclusion: "failure",
                  run_started_at: RUN_AT,
                },
              ]
            : [],
        }
      : {
          total_count: isReport ? 1 : 0,
          artifacts: isReport
            ? [
                {
                  expired: false,
                  created_at: RUN_AT,
                  expires_at: "2026-10-23T06:00:00.000Z",
                  workflow_run: { id: 1, head_sha: HEAD_SHA },
                },
              ]
            : [],
        };
    return await Promise.resolve(Result.ok(JSON.stringify([page])));
  };

test("a test that fails in some repeats of the gate reaches the history by its name", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "flaky-test-evidence-"));
  try {
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: {} }),
    );
    mkdirSync(path.join(root, "scripts"));
    const file = "scripts/repeated.test.ts";
    writeFileSync(
      path.join(root, file),
      `import { describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync("runs.txt", "x");
describe("outer", () => {
  test("every second run", () => {
    expect(readFileSync("runs.txt", "utf-8").length % 2).toBe(0);
  });
  test("steady", () => {
    expect(1).toBe(1);
  });
});
`,
    );
    const { targets, skipped } = selectTargets({
      root,
      changed: [file],
      hasDb: false,
    });
    const report = await executeGate({
      targets,
      skipped,
      reportFailureOutput: () => undefined,
    });
    expect(hasFailedTests(report)).toBe(true);
    const collected = (
      await collectEvidence({
        gh: githubWith(JSON.stringify(report satisfies FlakeReportFile)),
        repository: "stella/stella",
        now: NOW,
        workdir: path.join(root, "history"),
      })
    ).unwrap();
    expect(collected.skipped).toBe(0);
    expect(
      Object.keys(
        buildHistory({ evidence: collected.evidence, exists: () => true }),
      ),
    ).toEqual([testId({ file, name: "outer > every second run" })]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a run without a failed test has nothing for the history", async () => {
  const report = await executeGate({ targets: [], skipped: [] });
  expect(hasFailedTests(report)).toBe(false);
});
