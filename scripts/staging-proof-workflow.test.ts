import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "../packages/collation/src/collation";
import { isPathInside } from "../packages/portable-path/src/index";
import { evaluate } from "./github-expression";

const source = readFileSync(
  new URL("../.github/workflows/deploy-staging.yml", import.meta.url),
  "utf-8",
);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const promotionSteps = (candidate = source) => {
  const workflow: unknown = Bun.YAML.parse(candidate);
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    throw new TypeError("Workflow jobs are required");
  }
  const promotion = workflow["jobs"]["promote-staging"];
  if (!isRecord(promotion) || !Array.isArray(promotion["steps"])) {
    throw new TypeError("Staging promotion steps are required");
  }
  return promotion["steps"].map((step: unknown) => {
    if (!isRecord(step)) {
      throw new TypeError("Workflow step must be an object");
    }
    return step;
  });
};
const text = (step: Record<string, unknown>, field: string): string => {
  const value = step[field];
  if (typeof value !== "string") {
    throw new TypeError(`Step ${String(step["name"])} requires ${field}`);
  }
  return value;
};
const stepNamed = (name: string, candidate = source) => {
  const step = promotionSteps(candidate).find(
    (entry) => entry["name"] === name,
  );
  if (step === undefined) {
    throw new TypeError(`Missing staging proof step: ${name}`);
  }
  return step;
};

const PROOF_STEPS = [
  "Configure flaky-test quarantine",
  "Run staging web smoke",
  "Run staging response policy checks",
  "Run staging API chat smoke",
  "Run staging API model-turn smoke",
  "Check staging corpus search backend",
  "Run staging MCP user journeys",
  "Run deployed application journeys",
  "Require mock-model journey success",
];
const assertReadinessGates = (candidate = source) => {
  const steps = promotionSteps(candidate);
  const preflight = steps.findIndex((step) => step["id"] === "proof-readiness");
  const postflight = steps.findIndex(
    (step) => step["id"] === "candidate-served-after-smokes",
  );
  expect(preflight).toBeGreaterThan(-1);
  expect(postflight).toBeGreaterThan(preflight);
  expect(
    steps.slice(preflight + 1, postflight).map((step) => text(step, "name")),
  ).toEqual([
    "Install dependencies",
    "Login to GitHub Container Registry for browser images",
    "Verify image-provided Chromium",
    ...PROOF_STEPS,
  ]);
  for (const name of PROOF_STEPS) {
    const condition = text(stepNamed(name, candidate), "if");
    for (const readiness of [
      "",
      "environment-unavailable",
      "environment-interrupted",
      "proof-tooling-failure",
    ]) {
      expect(
        evaluate(condition, {
          values: {
            "steps.proof-readiness.outputs.status": readiness,
            "steps.smoke-deps.conclusion": "success",
            "steps.corpus-preflight.outcome": "success",
          },
          status: {
            cancelled: false,
            success: true,
            failure: false,
            always: true,
          },
          fallback: () => "",
        }),
        `${name} must wait for readiness`,
      ).toBe(false);
    }
    expect(
      evaluate(condition, {
        values: {
          "steps.proof-readiness.outputs.status": "ready",
          "steps.smoke-deps.conclusion": "success",
          "steps.corpus-preflight.outcome": "success",
        },
        status: {
          cancelled: false,
          success: true,
          failure: false,
          always: true,
        },
        fallback: () => "",
      }),
      `${name} runs when ready`,
    ).toBe(true);
  }
};

test("every staging proof step waits for explicit readiness", () => {
  assertReadinessGates();
  const unguarded = source.replaceAll(
    " && steps.proof-readiness.outputs.status == 'ready'",
    "",
  );
  expect(unguarded).not.toBe(source);
  expect(() => assertReadinessGates(unguarded)).toThrow(
    "must wait for readiness",
  );
});

test("proof integrity is checked after journeys even when they fail or are cancelled", () => {
  const steps = promotionSteps();
  const integrity = stepNamed("Verify candidate staging commit after smokes");
  const condition = text(integrity, "if");
  for (const outcome of ["success", "failure", "cancelled"]) {
    expect(
      evaluate(condition, {
        values: { "steps.proof-readiness.outcome": "success" },
        status: {
          always: true,
          success: outcome === "success",
          failure: outcome === "failure",
          cancelled: outcome === "cancelled",
        },
      }),
    ).toBe(true);
  }
  const index = steps.findIndex(
    (step) => step["id"] === "candidate-served-after-smokes",
  );
  expect(index).toBeGreaterThan(
    steps.findIndex((step) => step["id"] === "mock-journeys"),
  );
  expect(index).toBeLessThan(
    steps.findIndex((step) => step["name"] === "Record staging verification"),
  );
  expect(text(integrity, "run")).toContain(
    'staging-proof-readiness-cli.ts" finish',
  );
});

test("proof tooling is preserved from the workflow revision before target checkout", () => {
  expect(
    stepNamed("Verify staging serves the release commit and environment")[
      "env"
    ],
  ).toMatchObject({
    E2E_WEB_URL: "https://staging.stll.app",
    E2E_API_URL: "https://api-staging.stll.app",
  });
  const steps = promotionSteps();
  const tooling = stepNamed("Checkout GitHub API tooling");
  expect(tooling["with"]).toMatchObject({
    ref: `\${{ github.workflow_sha }}`,
  });
  if (!isRecord(tooling["with"])) {
    throw new TypeError("Workflow tooling checkout inputs are required");
  }
  expect(tooling["with"]["sparse-checkout"]).toContain(
    "scripts/staging-proof-readiness.ts",
  );
  expect(tooling["with"]["sparse-checkout"]).toContain(
    "scripts/staging-proof-readiness-cli.ts",
  );
  const preserve = steps.findIndex(
    (step) =>
      step["name"] === "Preserve staging proof tooling across source checkouts",
  );
  const target = steps.findIndex(
    (step) => step["name"] === "Checkout deployed source",
  );
  expect(preserve).toBeGreaterThan(-1);
  expect(preserve).toBeLessThan(target);
  expect(
    text(
      stepNamed("Preserve staging proof tooling across source checkouts"),
      "run",
    ),
  ).toContain("STAGING_PROOF_GATE_DIR=");
  expect(
    text(
      stepNamed("Verify staging serves the release commit and environment"),
      "run",
    ),
  ).toContain('staging-proof-readiness-cli.ts" monitor');
});

const assertPreservedImports = (entrypoint: string) => {
  const pending = [entrypoint];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const file = pending.pop();
    if (file === undefined) {
      throw new TypeError("Preserved import queue must contain a file");
    }
    if (visited.has(file)) {
      continue;
    }
    visited.add(file);
    expect(
      existsSync(file),
      `Workflow tooling must preserve ${path.basename(file)}`,
    ).toBe(true);
    const content = readFileSync(file, "utf-8");
    for (const match of content.matchAll(
      /\b(?:from\s*|import\s*)["'](\.[^"']+)["']/gu,
    )) {
      const dependency = match.at(1);
      if (dependency === undefined) {
        throw new TypeError("Relative import must contain a module path");
      }
      pending.push(
        path.resolve(
          path.dirname(file),
          dependency.endsWith(".ts") ? dependency : `${dependency}.ts`,
        ),
      );
    }
  }
  return visited.size;
};

type CopySparseCheckoutFileOptions = {
  fixtureRoot: string;
  checkoutPath: string;
  relativeFile: string;
};
const copySparseCheckoutFile = ({
  fixtureRoot,
  checkoutPath,
  relativeFile,
}: CopySparseCheckoutFileOptions) => {
  const checkout = path.resolve(fixtureRoot, checkoutPath);
  const destination = path.resolve(checkout, relativeFile);
  if (
    !isPathInside(fixtureRoot, checkout) ||
    !isPathInside(checkout, destination)
  ) {
    throw new TypeError(
      "Sparse checkout fixture must remain inside its temporary directory",
    );
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(path.resolve(import.meta.dir, "..", relativeFile), destination);
};

const exercisePreservation = (preserveScript: string) => {
  const directory = mkdtempSync(
    path.resolve(import.meta.dir, "../.staging-proof-copy-test-"),
  );
  try {
    const tooling = stepNamed("Checkout GitHub API tooling");
    if (!isRecord(tooling["with"])) {
      throw new TypeError("Workflow tooling checkout inputs are required");
    }
    const workspace = path.join(directory, "workspace");
    const checkoutPath = text(tooling["with"], "path");
    const runnerTemp = path.join(directory, "runner-temp");
    mkdirSync(runnerTemp, { recursive: true });
    for (const relativeFile of text(tooling["with"], "sparse-checkout")
      .trim()
      .split(/\s+/u)) {
      copySparseCheckoutFile({
        fixtureRoot: workspace,
        checkoutPath,
        relativeFile,
      });
    }
    const result = Bun.spawnSync(["bash", "-c", preserveScript], {
      cwd: workspace,
      env: {
        PATH: process.env["PATH"] ?? "",
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: runnerTemp,
        GITHUB_ENV: path.join(directory, "github-env"),
      },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const environment = readFileSync(
      path.join(directory, "github-env"),
      "utf-8",
    );
    const gateDirectory = /^STAGING_PROOF_GATE_DIR=(.+)$/mu
      .exec(environment)
      ?.at(1);
    if (gateDirectory === undefined) {
      throw new TypeError(
        "Preservation must publish its proof tooling directory",
      );
    }
    return assertPreservedImports(
      path.join(gateDirectory, "staging-proof-readiness-cli.ts"),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("preserved workflow tooling contains its complete relative import closure", () => {
  const script = text(
    stepNamed("Preserve staging proof tooling across source checkouts"),
    "run",
  );
  expect(exercisePreservation(script)).toBeGreaterThan(1);
  const helperCopy = script
    .split("\n")
    .findLast((line) => line.trimStart().startsWith("cp "));
  if (helperCopy === undefined) {
    throw new TypeError("Workflow tooling must copy its dependencies");
  }
  const missingHelper = script.replace(helperCopy, "");
  expect(missingHelper).not.toBe(script);
  expect(() => exercisePreservation(missingHelper)).toThrow(
    "Workflow tooling must preserve",
  );
});

const recordProofRun = (
  overrides: Record<string, string>,
  candidate = source,
) => {
  const directory = mkdtempSync(
    path.resolve(import.meta.dir, "../.staging-proof-test-"),
  );
  try {
    const written = path.join(directory, "written");
    writeFileSync(
      path.join(directory, "status-writer.sh"),
      `printf '%s|%s\\n' "$1" "$2" >> ${JSON.stringify(written)}\n`,
    );
    const script = text(
      stepNamed("Record staging verification", candidate),
      "run",
    );
    const result = Bun.spawnSync(
      [
        "bash",
        "-c",
        `gh() { cat >/dev/null; }; export -f gh\n${script}\nprintf '%s|%s' "$state" "$description"`,
      ],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          GH_RETRY_SCRIPT: path.resolve(import.meta.dir, "gh-retry.sh"),
          GITHUB_REPOSITORY: "stella/stella",
          GITHUB_RUN_ID: "1",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_STEP_SUMMARY: path.join(directory, "summary"),
          STAGING_STATUS_WRITER: path.join(directory, "status-writer.sh"),
          DEPLOYMENT_ID: "1",
          DEPLOY_SHA: "a".repeat(40),
          STAGING_PROOF_GATE_DIR: import.meta.dir,
          PROOF_READINESS: "ready",
          PROOF_ENVIRONMENT: "ready",
          WEB_SMOKE: "success",
          RESPONSE_POLICY: "success",
          API_SMOKE: "success",
          DEPLOYED_JOURNEYS: "success",
          MOCK_JOURNEYS: "success",
          JOB_STATUS: "success",
          CORPUS_PREFLIGHT: "failure",
          MCP_SMOKE: "skipped",
          CORPUS_SEARCH_WAIVED: "true",
          WAIVE_REASON: "Verification deferred; evidence=artifacts/check.log",
          ...overrides,
        },
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return {
      printed: result.stdout.toString(),
      written: existsSync(written) ? readFileSync(written, "utf-8") : "",
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
const recordProof = (overrides: Record<string, string>, candidate = source) =>
  recordProofRun(overrides, candidate).printed;

/** A PATH holding the final step's shell tools and gh-retry's, without Bun. */
const pathWithoutBun = (directory: string) => {
  for (const tool of [
    "bash",
    "jq",
    "cat",
    "mktemp",
    "rm",
    "sleep",
    "grep",
    "sed",
    "head",
    "tail",
    "tr",
    "date",
    "dirname",
    "mkdir",
    "wc",
  ]) {
    const located = Bun.which(tool);
    if (located === null) {
      throw new TypeError(`${tool} is required`);
    }
    symlinkSync(located, path.join(directory, tool));
  }
  return directory;
};

test("a checkout failure before Bun still ends the pending status with a tooling error", () => {
  const bin = mkdtempSync(path.resolve(import.meta.dir, "../.staging-no-bun-"));
  try {
    const expected =
      "error|Staging proof tooling failure: Bun was not set up (run 1)";
    expect(
      recordProofRun({ PATH: pathWithoutBun(bin), CORPUS_SEARCH_WAIVED: "" }),
    ).toEqual({ printed: expected, written: `${expected}\n` });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
  // With Bun the verdict and its status are unchanged.
  expect(recordProofRun({}).written).toStartWith("success|waived:");
});

test("environment conclusions remain errors before any named waiver is considered", () => {
  expect(stepNamed("Record staging verification")["env"]).toMatchObject({
    PROOF_READINESS: `\${{ steps.proof-readiness.outputs.status }}`,
    PROOF_GAPS: `\${{ steps.candidate-served-after-smokes.outputs.gaps }}`,
  });
  expect(recordProof({})).toStartWith("success|waived:");
  expect(recordProof({ PROOF_READINESS: "environment-unavailable" })).toBe(
    "error|Staging environment unavailable; rerun proof: 1",
  );
  for (const status of ["environment-interrupted"]) {
    expect(recordProof({ PROOF_ENVIRONMENT: status })).toStartWith(
      "error|Staging environment interrupted; rerun proof:",
    );
  }
  expect(
    recordProof({ PROOF_ENVIRONMENT: "recovered", WEB_SMOKE: "failure" }),
  ).toBe("error|Staging environment interrupted; rerun proof: 1");
  expect(recordProof({ PROOF_READINESS: "" })).toStartWith("error|");
});

test("a repeat reports the affected surface and gap before waiver evaluation", () => {
  for (const environment of ["recovered", "environment-interrupted"]) {
    expect(
      recordProof({
        GITHUB_RUN_ATTEMPT: "2",
        PROOF_ENVIRONMENT: environment,
        PROOF_GAPS: "web 59000 ms",
        WEB_SMOKE: "failure",
      }),
    ).toBe("failure|Staging readiness gap: web 59000 ms (run 1)");
  }
});

test("proof tooling failures remain distinct before waiver evaluation", () => {
  for (const overrides of [
    { PROOF_READINESS: "proof-tooling-failure" },
    { PROOF_ENVIRONMENT: "proof-tooling-failure" },
    { PROOF_ENVIRONMENT: "" },
    { PROOF_READINESS: "" },
  ]) {
    const result = recordProof(overrides);
    expect(result).toStartWith("error|Staging proof tooling failure:");
    expect(result).not.toContain("rerun");
    expect(result).not.toContain("waived:");
  }
});

const workflowJobs = () => {
  const workflow: unknown = Bun.YAML.parse(source);
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    throw new TypeError("Workflow jobs are required");
  }
  return workflow["jobs"];
};

test("mock-model journeys run alongside promotion for the same eligible commit with only Docker Hub secrets", () => {
  const jobs = workflowJobs();
  const promotion = jobs["promote-staging"];
  const journeys = jobs["mock-model-journeys"];
  if (
    !isRecord(promotion) ||
    !isRecord(journeys) ||
    !Array.isArray(journeys["steps"])
  ) {
    throw new TypeError("Both staging jobs are required");
  }
  expect(journeys["needs"]).toEqual(promotion["needs"]);
  expect(journeys["if"]).toBe(promotion["if"]);
  expect(promotion["needs"]).not.toContain("mock-model-journeys");
  expect(journeys["environment"]).toBeUndefined();
  const serialized = JSON.stringify(journeys);
  const secrets = [...serialized.matchAll(/secrets\.([A-Z_]+)/gu)].map(
    (match) => match[1] ?? "",
  );
  expect(secrets.toSorted(compareCodeUnit)).toEqual([
    "DOCKERHUB_TOKEN",
    "DOCKERHUB_USERNAME",
  ]);
  const steps = journeys["steps"].filter(isRecord);
  const checkout = steps.find(
    (step) => step["name"] === "Checkout journey source",
  );
  const run = steps.find((step) => step["id"] === "mock-journeys");
  expect(checkout?.["with"]).toMatchObject({
    ref: `\${{ needs.resolve.outputs.sha }}`,
  });
  expect(run?.["uses"]).toBe("./.github/actions/user-journeys");
  expect(run?.["with"]).toMatchObject({
    project: "local-stack",
    "expected-commit": `\${{ needs.resolve.outputs.sha }}`,
  });
  expect(
    steps.find((step) => step["uses"] === "./.github/actions/user-journeys"),
  ).toBe(run);
  expect(
    promotionSteps().some(
      (step) =>
        isRecord(step["with"]) && step["with"]["project"] === "local-stack",
    ),
  ).toBe(false);
  expect(journeys["name"]).toBe("Mock-model application journeys");
  const barrier = stepNamed("Require mock-model journey success");
  expect(barrier["id"]).toBe("mock-journeys");
  expect(stepNamed("Record staging verification")["env"]).toMatchObject({
    MOCK_JOURNEYS: `\${{ steps.mock-journeys.outcome }}`,
    DEPLOY_SHA: `\${{ needs.resolve.outputs.sha }}`,
  });
});

/** One jobs listing, answered only to a request for that run attempt. */
type JobsAnswer = { attempt: 1 | 2; body: string };

const runJourneyBarrier = (
  responses: readonly JobsAnswer[],
  candidate = source,
) => {
  const directory = mkdtempSync(
    path.resolve(import.meta.dir, "../.staging-journey-barrier-"),
  );
  try {
    const helper = path.join(directory, "api.sh");
    writeFileSync(
      path.join(directory, "responses.json"),
      JSON.stringify(responses),
    );
    // The next answer names the attempt it belongs to; a request for any
    // other address is refused, so an answer never reaches the wrong attempt.
    writeFileSync(
      helper,
      `#!/usr/bin/env bash
set -euo pipefail
counter_file="$BARRIER_DIRECTORY/counter"
count=0
if [[ -f "$counter_file" ]]; then count="$(cat "$counter_file")"; fi
attempt="$(jq -er --argjson index "$count" '.[$index].attempt // error("No response")' "$BARRIER_DIRECTORY/responses.json")"
[[ "$*" == "api --paginate --slurp repos/stella/stella/actions/runs/7/attempts/$attempt/jobs?per_page=100" ]] || { echo "Refused address: $*" >&2; exit 2; }
jq -er --argjson index "$count" '.[$index].body' "$BARRIER_DIRECTORY/responses.json"
echo "$((count + 1))" > "$counter_file"
`,
    );
    const result = Bun.spawnSync(
      [
        "bash",
        "-c",
        `sleep() { :; }; export -f sleep
${text(stepNamed("Require mock-model journey success", candidate), "run")}`,
      ],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          GH_RETRY_SCRIPT: helper,
          GITHUB_REPOSITORY: "stella/stella",
          GITHUB_RUN_ID: "7",
          GITHUB_RUN_ATTEMPT: "2",
          BARRIER_DIRECTORY: directory,
        },
      },
    );
    return {
      code: result.exitCode,
      stderr: result.stderr.toString(),
      stdout: result.stdout.toString(),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
const journeyResponse = (status: string, conclusion: string | null) =>
  JSON.stringify([
    {
      jobs: [
        {
          name: "Mock-model application journeys",
          status,
          conclusion,
        },
      ],
    },
  ]);

test("the barrier reuses a successful sibling only when a failed-jobs rerun omitted it", () => {
  const absent = JSON.stringify([{ jobs: [] }]);
  const passed = journeyResponse("completed", "success");
  const failed = journeyResponse("completed", "failure");
  const current = (body: string): JobsAnswer => ({ attempt: 2, body });
  const first = (body: string): JobsAnswer => ({ attempt: 1, body });
  expect(runJourneyBarrier([current(absent), first(passed)]).code).toBe(0);
  expect(runJourneyBarrier([current(absent), first(failed)]).code).not.toBe(0);
  expect(runJourneyBarrier([current(failed), first(passed)]).code).not.toBe(0);
  expect(runJourneyBarrier([current(passed)]).code).toBe(0);
  expect(
    runJourneyBarrier([
      current(journeyResponse("queued", null)),
      current(journeyResponse("in_progress", null)),
      current(passed),
    ]).code,
  ).toBe(0);
  // An answer reaches only the attempt it belongs to.
  const misaddressed = runJourneyBarrier([first(passed)]);
  expect(misaddressed.code).not.toBe(0);
  expect(misaddressed.stderr).toContain(
    "Refused address: api --paginate --slurp repos/stella/stella/actions/runs/7/attempts/2/jobs",
  );
  // A barrier that read the omitted sibling from the current attempt again
  // would find no result, never the first attempt's success.
  const rereadsCurrent = source.replace(
    "/attempts/1/jobs?per_page=100",
    "/attempts/2/jobs?per_page=100",
  );
  expect(rereadsCurrent).not.toBe(source);
  expect(
    runJourneyBarrier([current(absent), first(passed)], rereadsCurrent).code,
  ).not.toBe(0);
  for (const conclusion of [
    "failure",
    "cancelled",
    "skipped",
    "timed_out",
    "neutral",
    null,
  ]) {
    const result = runJourneyBarrier([
      current(journeyResponse("completed", conclusion)),
    ]);
    expect(result.code, JSON.stringify({ conclusion, ...result })).not.toBe(0);
  }
  for (const response of [
    "invalid",
    JSON.stringify([{ jobs: [] }]),
    JSON.stringify([
      {
        jobs: [
          {
            name: "Mock-model application journeys",
            status: "completed",
            conclusion: "success",
          },
          {
            name: "Mock-model application journeys",
            status: "completed",
            conclusion: "failure",
          },
        ],
      },
    ]),
  ]) {
    expect(runJourneyBarrier([current(response)]).code).not.toBe(0);
  }
  for (const outcome of ["failure", "skipped", "cancelled", ""]) {
    expect(recordProof({ MOCK_JOURNEYS: outcome })).toStartWith("failure|");
  }
});

const CANDIDATE = "c".repeat(40);
const OTHER_COMMIT = "d".repeat(40);
const candidateTags = (...names: string[]) => ({
  "repos/stella/stella/git/matching-refs/tags/v1.2.3-rc.": names.map(
    (name) => ({ ref: `refs/tags/${name}` }),
  ),
});
const candidateTag = (name: string, type: string, sha: string) => ({
  [`repos/stella/stella/git/ref/tags/${name}`]: { object: { type, sha } },
});
const releasePull = (sha: string, repository = "stella/stella") => ({
  "repos/stella/stella/pulls?state=open&base=main&head=stella:release/v1.2.3": [
    { head: { sha, repo: { full_name: repository } } },
  ],
});
const currentCandidate = {
  ...candidateTags("v1.2.3-rc.1", "v1.2.3-rc.2"),
  ...candidateTag("v1.2.3-rc.2", "commit", CANDIDATE),
  ...releasePull(CANDIDATE),
};

/** Answers only the listed API addresses, applying the step's `--jq` filter. */
const runCandidateCheck = (
  answers: Record<string, unknown>,
  releaseRef = "v1.2.3-rc.2",
) => {
  const directory = mkdtempSync(
    path.resolve(import.meta.dir, "../.staging-candidate-current-"),
  );
  try {
    writeFileSync(
      path.join(directory, "answers.json"),
      JSON.stringify(answers),
    );
    const helper = path.join(directory, "api.sh");
    writeFileSync(
      helper,
      `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == api ]] || exit 2
shift
filter="" address=""
while (($#)); do
  case "$1" in
    --paginate) shift ;;
    --jq) filter="$2"; shift 2 ;;
    -*) echo "Refused flag: $1" >&2; exit 2 ;;
    *) [[ -z "$address" ]] || exit 2; address="$1"; shift ;;
  esac
done
body="$(jq -ec --arg address "$address" '.[$address] // error("refused")' "$CANDIDATE_DIRECTORY/answers.json")" || { echo "Refused address: $address" >&2; exit 2; }
if [[ -n "$filter" ]]; then jq -r "$filter" <<< "$body"; else printf '%s\\n' "$body"; fi
`,
    );
    const result = Bun.spawnSync(
      [
        "bash",
        "-c",
        text(stepNamed("Require the release candidate to be current"), "run"),
      ],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          GH_RETRY_SCRIPT: helper,
          GITHUB_REPOSITORY: "stella/stella",
          GITHUB_REPOSITORY_OWNER: "stella",
          RELEASE_REF: releaseRef,
          CANDIDATE_SHA: CANDIDATE,
          CANDIDATE_DIRECTORY: directory,
        },
      },
    );
    return {
      code: result.exitCode,
      output: `${result.stdout.toString()}${result.stderr.toString()}`,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("every candidate promotion confirms the candidate is current after the owner wait and before dispatch", () => {
  const names = promotionSteps().map((step) => step["name"]);
  const check = names.indexOf("Require the release candidate to be current");
  expect(check).toBeGreaterThan(
    names.indexOf("Wait for the current staging owner"),
  );
  expect(check).toBeLessThan(names.indexOf("Deploy to staging"));
  expect(
    stepNamed("Require the release candidate to be current"),
  ).toMatchObject({
    if: "inputs.release_ref != ''",
    env: {
      RELEASE_REF: `\${{ inputs.release_ref }}`,
      CANDIDATE_SHA: `\${{ needs.resolve.outputs.sha }}`,
    },
  });
  expect(workflowJobs()["promote-staging"]).toMatchObject({
    permissions: { "pull-requests": "read" },
  });
});

test("a stale release candidate stops before dispatch with the reason", () => {
  expect(runCandidateCheck(currentCandidate)).toMatchObject({ code: 0 });
  // Candidate numbers order numerically, not as text.
  const tenth = {
    ...candidateTags("v1.2.3-rc.9", "v1.2.3-rc.10"),
    ...candidateTag("v1.2.3-rc.10", "commit", CANDIDATE),
    ...releasePull(CANDIDATE),
  };
  expect(runCandidateCheck(tenth, "v1.2.3-rc.10").code).toBe(0);
  const annotated = {
    ...currentCandidate,
    ...candidateTag("v1.2.3-rc.2", "tag", "e".repeat(40)),
    [`repos/stella/stella/git/tags/${"e".repeat(40)}`]: {
      object: { type: "commit", sha: CANDIDATE },
    },
  };
  expect(runCandidateCheck(annotated).code).toBe(0);
  const stale = (reason: string) =>
    `::error::Release candidate v1.2.3-rc.2 at ${CANDIDATE} is no longer current: ${reason}.`;
  for (const [answers, reason, releaseRef] of [
    [
      { ...currentCandidate, ...candidateTags("v1.2.3-rc.2", "v1.2.3-rc.3") },
      "the newest candidate tag is v1.2.3-rc.3",
      "v1.2.3-rc.2",
    ],
    [
      {
        ...currentCandidate,
        ...candidateTag("v1.2.3-rc.2", "commit", OTHER_COMMIT),
      },
      `tag v1.2.3-rc.2 points at ${OTHER_COMMIT}`,
      "v1.2.3-rc.2",
    ],
    [
      {
        ...annotated,
        [`repos/stella/stella/git/tags/${"e".repeat(40)}`]: {
          object: { type: "commit", sha: OTHER_COMMIT },
        },
      },
      `tag v1.2.3-rc.2 points at ${OTHER_COMMIT}`,
      "v1.2.3-rc.2",
    ],
    [
      { ...currentCandidate, ...releasePull(OTHER_COMMIT) },
      "the open release/v1.2.3 pull request no longer heads it",
      "v1.2.3-rc.2",
    ],
    [
      { ...currentCandidate, ...releasePull(CANDIDATE, "fork/stella") },
      "the open release/v1.2.3 pull request no longer heads it",
      "v1.2.3-rc.2",
    ],
  ] as const) {
    const result = runCandidateCheck(answers, releaseRef);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain(stale(reason));
  }
  const ninth = runCandidateCheck(tenth, "v1.2.3-rc.9");
  expect(ninth.code).toBe(1);
  expect(ninth.output).toContain(
    `v1.2.3-rc.9 at ${CANDIDATE} is no longer current: the newest candidate tag is v1.2.3-rc.10.`,
  );
  // An unanswered address fails the check instead of passing it.
  const noPull = Object.fromEntries(
    Object.entries(currentCandidate).filter(
      ([address]) => !address.includes("/pulls?"),
    ),
  );
  expect(runCandidateCheck(noPull).code).not.toBe(0);
});

test("quarantine tooling survives a deployed checkout without the action", () => {
  const root = mkdtempSync(
    path.resolve(import.meta.dir, "../.quarantine-tooling-test-"),
  );
  try {
    const workspace = path.join(root, "workspace");
    const runnerTemp = path.join(root, "runner-temp");
    mkdirSync(runnerTemp, { recursive: true });
    const checkout = stepNamed("Checkout quarantine tooling");
    if (!isRecord(checkout["with"])) {
      throw new TypeError("Quarantine checkout inputs are required");
    }
    expect(checkout["uses"]).toBe(
      stepNamed("Checkout deployed source")["uses"],
    );
    expect(checkout["with"]).toMatchObject({
      ref: `\${{ github.workflow_sha }}`,
      "persist-credentials": false,
      path: ".quarantine-tooling",
    });
    for (const relativeFile of text(checkout["with"], "sparse-checkout")
      .trim()
      .split(/\s+/u)) {
      copySparseCheckoutFile({
        fixtureRoot: workspace,
        checkoutPath: ".quarantine-tooling",
        relativeFile,
      });
    }
    const environment = {
      PATH: process.env["PATH"] ?? "",
      GITHUB_WORKSPACE: workspace,
      RUNNER_TEMP: runnerTemp,
      GITHUB_ENV: path.join(root, "github-env"),
    };
    const preserve = stepNamed(
      "Preserve quarantine tooling across source checkouts",
    );
    const restore = stepNamed(
      "Restore quarantine tooling after source checkout",
    );
    for (const step of [
      checkout,
      preserve,
      restore,
      stepNamed("Configure flaky-test quarantine"),
    ]) {
      expect(step["env"]).toBeUndefined();
    }
    const steps = promotionSteps();
    const target = steps.findIndex(
      (step) => step["name"] === "Checkout deployed source",
    );
    expect(
      steps.indexOf(
        steps.find((step) => step["name"] === "Checkout quarantine tooling") ??
          {},
      ),
    ).toBeLessThan(target);
    expect(
      Bun.spawnSync(["bash", "-c", text(preserve, "run")], {
        cwd: workspace,
        env: environment,
      }).exitCode,
    ).toBe(0);
    rmSync(workspace, { recursive: true, force: true });
    mkdirSync(workspace);
    expect(
      existsSync(
        path.join(
          workspace,
          ".github/actions/flaky-test-quarantine/action.yml",
        ),
      ),
    ).toBe(false);
    expect(
      Bun.spawnSync(["bash", "-c", text(restore, "run")], {
        cwd: workspace,
        env: environment,
      }).exitCode,
    ).toBe(0);
    const tooling = path.join(workspace, ".quarantine-tooling");
    for (const entry of ["main.mjs", "post.mjs"]) {
      expect(
        assertPreservedImports(
          path.join(tooling, ".github/actions/flaky-test-quarantine", entry),
        ),
      ).toBeGreaterThan(1);
      expect(
        assertPreservedImports(
          path.join(tooling, ".github/actions/docker-login", entry),
        ),
      ).toBeGreaterThan(1);
    }
    const configured = Bun.spawnSync(
      [
        process.execPath,
        path.join(tooling, ".github/actions/flaky-test-quarantine/main.mjs"),
      ],
      { cwd: workspace, env: environment },
    );
    expect(configured.exitCode, configured.stderr.toString()).toBe(0);
    expect(readFileSync(environment.GITHUB_ENV, "utf-8")).toContain(
      `--preload=${tooling}/scripts/flaky-test-quarantine-preload.ts`,
    );
    expect(stepNamed("Configure flaky-test quarantine")["with"]).toEqual({
      token: `\${{ github.token }}`,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const retryWorkflow: unknown = Bun.YAML.parse(
  readFileSync(
    new URL("../.github/workflows/release-tag.yml", import.meta.url),
    "utf-8",
  ),
);
if (!isRecord(retryWorkflow) || !isRecord(retryWorkflow["jobs"])) {
  throw new TypeError("Release jobs required");
}
const retry = retryWorkflow["jobs"]["retry-staging-proof"];
if (!isRecord(retry) || !Array.isArray(retry["steps"])) {
  throw new TypeError("Retry job required");
}
const retryStep: unknown = retry["steps"].at(-1);
if (!isRecord(retryStep)) {
  throw new TypeError("Retry step required");
}
const sha = "a".repeat(40);
const title = `Staging release proof v1.2.3-rc.2 ${sha}`;

test("only the first failed staging dispatch from main enters the retry job", () => {
  expect(retry["concurrency"]).toEqual({
    group: `retry-staging-proof-\${{ github.event.workflow_run.id }}`,
    "cancel-in-progress": false,
  });
  const condition = text(retry, "if");
  const eligible = (
    expression: string,
    overrides: Record<string, string | number>,
  ) =>
    evaluate(expression, {
      values: {
        "github.event_name": "workflow_run",
        "github.repository": "stella/stella",
        "github.event.workflow_run.head_repository.full_name": "stella/stella",
        "github.event.workflow_run.head_branch": "main",
        "github.event.workflow_run.event": "workflow_dispatch",
        "github.event.workflow_run.path":
          ".github/workflows/deploy-staging.yml",
        "github.event.workflow_run.conclusion": "failure",
        "github.event.workflow_run.run_attempt": 1,
        "github.event.workflow_run.display_title": title,
        ...overrides,
      },
    });
  expect(eligible(condition, {})).toBe(true);
  for (const [field, value] of Object.entries({
    run_attempt: 2,
    conclusion: "success",
    event: "push",
    path: ".github/workflows/main-heavy.yml",
    head_branch: "release/v1.2.3",
    "head_repository.full_name": "fork/stella",
    display_title: `Deploy main to staging ${sha}`,
  })) {
    expect(
      eligible(condition, { [`github.event.workflow_run.${field}`]: value }),
      field,
    ).toBe(false);
  }
  const repeated = condition.replace("run_attempt == 1", "run_attempt <= 2");
  expect(repeated).not.toBe(condition);
  expect(
    eligible(repeated, { "github.event.workflow_run.run_attempt": 2 }),
  ).toBe(true);
});

test("only a current interruption repeats failed jobs of the owning run and a refused request fails visibly", () => {
  const directory = mkdtempSync(
    path.resolve(import.meta.dir, "../.staging-retry-"),
  );
  try {
    mkdirSync(path.join(directory, "scripts"));
    writeFileSync(
      path.join(directory, "scripts/gh-retry.sh"),
      `set -eu
case "$*" in
  "api --paginate --slurp repos/stella/stella/commits/$SHA/statuses?per_page=100") echo "$STATUSES" ;;
  "api repos/stella/stella/pulls?state=open&base=main&head=stella:release/v1.2.3") echo "$PULLS" ;;
  "api repos/stella/stella/actions/runs/7 --jq .run_attempt") echo "$ATTEMPT" ;;
  "api repos/stella/stella/actions/runs/7/rerun-failed-jobs --method POST") echo repeat; exit "$POST_CODE" ;;
  *) exit 99 ;;
esac`,
    );
    const [state, description] = recordProof({
      GITHUB_RUN_ID: "7",
      PROOF_MAIN_BASE: sha,
      PROOF_ENVIRONMENT: "recovered",
      DEPLOYED_JOURNEYS: "failure",
      JOB_STATUS: "failure",
    }).split("|");
    const status = {
      context: "staging/verified",
      creator: { login: "github-actions[bot]" },
      target_url: "https://github.com/stella/stella/actions/runs/7",
      state,
      description,
    };
    const run = (overrides: Record<string, string>) =>
      Bun.spawnSync(
        [
          "bash",
          "-c",
          `git() {
      case "$1" in
        tag) echo "$LATEST" ;;
        rev-parse) echo "$TARGET" ;;
        show-ref) [[ "$FINAL" == present ]] ;;
        *) return 99 ;;
      esac
    }
${text(retryStep, "run")}`,
        ],
        {
          cwd: directory,
          env: {
            PATH: process.env["PATH"] ?? "",
            GITHUB_REPOSITORY: "stella/stella",
            GITHUB_REPOSITORY_OWNER: "stella",
            GITHUB_SERVER_URL: "https://github.com",
            PROOF_RUN: "7",
            PROOF_TITLE: title,
            SHA: sha,
            TARGET: sha,
            LATEST: "v1.2.3-rc.2",
            FINAL: "absent",
            ATTEMPT: "1",
            POST_CODE: "0",
            STATUSES: JSON.stringify([[status]]),
            PULLS: JSON.stringify([
              { head: { sha, repo: { full_name: "stella/stella" } } },
            ]),
            ...overrides,
          },
        },
      );
    const result = run({});
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toBe("repeat\n");
    for (const overrides of [
      { LATEST: "v1.2.3-rc.3" },
      { TARGET: "b".repeat(40) },
      { FINAL: "present" },
      { PULLS: "[]" },
      { ATTEMPT: "2" },
      ...[
        { state: "failure" },
        { target_url: `${status.target_url}1` },
        { description: "Staging proof tooling failure: 7" },
        { creator: { login: "other" } },
      ].map((change) => ({
        STATUSES: JSON.stringify([[{ ...status, ...change }, status]]),
      })),
    ]) {
      const skipped = run(overrides);
      expect(skipped.exitCode, skipped.stderr.toString()).toBe(0);
      expect(skipped.stdout.toString()).toBe("");
    }
    const refused = run({ POST_CODE: "1" });
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout.toString()).toContain("::error::");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
