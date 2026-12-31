import { panic, Result } from "better-result";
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

import { DIGEST_VERSION } from "./ci-failure-digest";
import { executeGate, hasFailedTests, selectTargets } from "./flake-gate";
import {
  DIGEST_EVIDENCE,
  EVIDENCE_ARTIFACTS,
  type EvidenceArtifact,
  FLAKE_REPORT_EVIDENCE,
  type FlakeReportFile,
  HISTORY_WINDOW_DAYS,
  QUARANTINE_EVIDENCE,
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
  ...EVIDENCE_ARTIFACTS.flatMap((evidence) =>
    evidence.workflows
      .filter(
        (workflow) =>
          !uploads.some(
            (upload) =>
              upload.workflow === workflow &&
              givesName(upload, evidence) &&
              holdsFile(upload, evidence),
          ),
      )
      .map(
        (workflow) =>
          `${evidence.artifact} is read and never uploaded by ${workflow}`,
      ),
  ),
  ...uploads
    .filter(
      (upload) =>
        EVIDENCE_ARTIFACTS.some((evidence) => holdsFile(upload, evidence)) &&
        !READ_ELSEWHERE.some((prefix) => upload.name.startsWith(prefix)) &&
        !EVIDENCE_ARTIFACTS.some(
          (evidence) =>
            evidence.workflows.includes(upload.workflow) &&
            givesName(upload, evidence) &&
            holdsFile(upload, evidence),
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
    const { artifact, file, workflows } = FLAKE_REPORT_EVIDENCE;
    const others = uploads.filter(({ name }) => name !== artifact);
    for (const workflow of workflows) {
      const rest = uploads.filter(
        (upload) => upload.name !== artifact || upload.workflow !== workflow,
      );
      const upload = {
        name: artifact,
        path: file,
        "retention-days": HISTORY_WINDOW_DAYS + 1,
        workflow,
      };
      const missing = `${artifact} is read and never uploaded by ${workflow}`;
      expect(disagreements([...rest, upload])).toEqual([]);
      expect(disagreements(rest)).toEqual([missing]);
      expect(disagreements([...rest, { ...upload, name: "repeats" }])).toEqual([
        missing,
        "repeats is uploaded and never read",
      ]);
      expect(
        disagreements([
          ...rest,
          { ...upload, "retention-days": HISTORY_WINDOW_DAYS },
        ]),
      ).toEqual([`${artifact} expires inside the history window`]);
    }
    expect(disagreements(others)).toHaveLength(workflows.length);
  });
});

const NOW = new Date("2026-10-16T06:00:00.000Z");
const RUN_AT = "2026-10-15T06:00:00.000Z";
const HEAD_SHA = "1".repeat(40);

const REPOSITORY = "stella/stella";

type CiRun = {
  /** Where its branch lives; null when GitHub names no repository. */
  readonly headRepository: string | null;
  /** The content of the evidence file it uploaded. */
  readonly content: string;
};

/** GitHub with these CI runs, which all uploaded the same kind of evidence. */
const githubWith =
  ({ artifact, file }: EvidenceArtifact, runs: readonly CiRun[]): Gh =>
  async (args) => {
    if (args.at(0) === "run") {
      const dir = args.at(args.indexOf("--dir") + 1) ?? "";
      const name = file.startsWith(".") ? `outcomes${file}` : file;
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, name),
        runs.at(Number(args.at(2)) - 1)?.content ?? "",
      );
      return await Promise.resolve(Result.ok(""));
    }
    const url = args.at(-1) ?? "";
    if (url.includes("/jobs?")) {
      return await Promise.resolve(Result.ok(JSON.stringify([{ jobs: [] }])));
    }
    if (url.includes("/workflows/")) {
      const listed =
        url.includes("/workflows/ci.yml/runs") && url.includes("2026-10-15")
          ? runs
          : [];
      const page = {
        total_count: listed.length,
        workflow_runs: listed.map(({ headRepository }, index) => ({
          id: index + 1,
          head_sha: HEAD_SHA,
          conclusion: "failure",
          head_repository:
            headRepository === null ? null : { full_name: headRepository },
          run_started_at: RUN_AT,
        })),
      };
      return await Promise.resolve(Result.ok(JSON.stringify([page])));
    }
    const uploaded = url.includes(`name=${artifact}&`) ? runs : [];
    const page = {
      total_count: uploaded.length,
      artifacts: uploaded.map((_, index) => ({
        expired: false,
        created_at: RUN_AT,
        expires_at: "2026-10-23T06:00:00.000Z",
        workflow_run: { id: index + 1, head_sha: HEAD_SHA },
      })),
    };
    return await Promise.resolve(Result.ok(JSON.stringify([page])));
  };

const collect = async (evidence: EvidenceArtifact, runs: readonly CiRun[]) => {
  const workdir = mkdtempSync(path.join(os.tmpdir(), "flaky-test-evidence-"));
  try {
    return (
      await collectEvidence({
        gh: githubWith(evidence, runs),
        repository: REPOSITORY,
        now: NOW,
        workdir,
      })
    ).unwrap();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
};

test("the queue model job's quarantine outcomes reach the history reader", async () => {
  const record = { type: "loaded", file: "model.test.ts" } as const;
  const read = await collect(
    {
      artifact: "flaky-test-quarantine-api-tear",
      workflows: ["ci.yml"],
      file: ".jsonl",
    },
    [{ headRepository: REPOSITORY, content: JSON.stringify(record) }],
  );
  expect(
    read.evidence.quarantineReports.flatMap(({ records }) => records),
  ).toEqual([record]);
});

const [quarantineEvidence = panic("No quarantine artifact")] =
  QUARANTINE_EVIDENCE;

describe.each([
  {
    kind: "digests",
    evidence: DIGEST_EVIDENCE,
    content: JSON.stringify({ version: DIGEST_VERSION, failures: [] }),
  },
  {
    kind: "flakeReports",
    evidence: FLAKE_REPORT_EVIDENCE,
    content: JSON.stringify({
      results: [{ file: "a.test.ts", runs: 2, failedTests: { a: 1 } }],
    }),
  },
  {
    kind: "quarantineReports",
    evidence: quarantineEvidence,
    content: `${JSON.stringify({ type: "loaded", file: "a.test.ts" })}\n`,
  },
] as const)("the evidence of a run: $kind", ({ kind, evidence, content }) => {
  test("is read from the runs of this repository's branches", async () => {
    const own = { headRepository: REPOSITORY, content };
    const { evidence: read } = await collect(evidence, [
      { headRepository: "octocat/stella", content },
      own,
      { headRepository: null, content },
    ]);
    expect(read[kind].map(({ url }) => url)).toEqual([
      `https://github.com/${REPOSITORY}/actions/runs/2`,
    ]);
    expect(read.runs).toHaveLength(1);
  });

  test("is counted as unreadable when it is no JSON, and the others stay", async () => {
    const read = await collect(
      evidence,
      [content, content.slice(0, -3), content].map((text) => ({
        headRepository: REPOSITORY,
        content: text,
      })),
    );
    expect(read.evidence[kind].map(({ url }) => url)).toEqual(
      [1, 3].map((id) => `https://github.com/${REPOSITORY}/actions/runs/${id}`),
    );
    expect(read.skipped).toBe(1);
  });
});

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
    const collected = await collect(FLAKE_REPORT_EVIDENCE, [
      {
        headRepository: REPOSITORY,
        content: JSON.stringify(report satisfies FlakeReportFile),
      },
    ]);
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
