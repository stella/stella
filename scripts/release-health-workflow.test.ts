import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { previousRelease, RELEASE_HEALTH_ASSET } from "./release-health";
import { sourceLineNumber } from "./source-line-number.ts";

const WORKFLOWS = path.join(import.meta.dir, "../.github/workflows");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const workflow = (file: string) => {
  const source = readFileSync(path.join(WORKFLOWS, file), "utf-8");
  const parsed: unknown = Bun.YAML.parse(source);
  if (!isRecord(parsed) || !isRecord(parsed["jobs"])) {
    throw new TypeError(`${file} requires jobs`);
  }
  return { source, jobs: parsed["jobs"], on: parsed["on"] };
};

const job = (jobs: Record<string, unknown>, name: string) => {
  const found = jobs[name];
  if (!isRecord(found)) {
    throw new TypeError(`missing job ${name}`);
  }
  return found;
};

const runs = (found: Record<string, unknown>): string =>
  (Array.isArray(found["steps"]) ? found["steps"] : [])
    .map((step: unknown) =>
      isRecord(step) && typeof step["run"] === "string" ? step["run"] : "",
    )
    .join("\n");

describe("release health workflows", () => {
  test("production promotion waits for the previous release's gate", () => {
    const { jobs } = workflow("release.yml");
    const gate = job(jobs, "release-health-gate");

    expect(job(jobs, "promote-production")["needs"]).toContain(
      "release-health-gate",
    );
    expect(gate["if"]).toBe(job(jobs, "promote-production")["if"]);
    expect(runs(gate)).toContain("scripts/release-health.ts gate");
    expect(runs(gate)).toContain(`--pattern ${RELEASE_HEALTH_ASSET}`);
  });

  test("the promotion starts the window the gate later reads", () => {
    const release = workflow("release.yml");
    const health = workflow("release-health.yml");
    const dispatch = job(release.jobs, "dispatch-release-health");

    expect(dispatch["needs"]).toContain("promote-production");
    expect(runs(dispatch)).toContain(
      'gh-dispatch-workflow.sh "$GITHUB_REPOSITORY" release-health.yml main',
    );
    expect(runs(dispatch)).toContain('"release_ref=$RELEASE_REF"');
    expect(health.on).toHaveProperty(
      "workflow_dispatch.inputs.release_ref.required",
      true,
    );
    const window = runs(job(health.jobs, "window"));
    expect(window).toContain(
      `--verdict "$RUNNER_TEMP/${RELEASE_HEALTH_ASSET}"`,
    );
    expect(window).toContain(
      `release upload "$RELEASE_REF" "$RUNNER_TEMP/${RELEASE_HEALTH_ASSET}"`,
    );
  });

  test("a verdict other than healthy alerts through the failed-run path", () => {
    const alerts = readFileSync(
      path.join(WORKFLOWS, "scheduled-run-alerts.yml"),
      "utf-8",
    );

    expect(alerts).toContain("- Release health");
    expect(alerts).toContain('".github/workflows/release-health.yml"');
  });
});

test("the public verdict survives private token or persistence failures", () => {
  const { jobs } = workflow("release-health.yml");
  const window = job(jobs, "window");
  const steps = window["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("window requires steps");
  }
  const persistence = steps.findIndex(
    (step: unknown) =>
      isRecord(step) &&
      typeof step["run"] === "string" &&
      step["run"].includes("scripts/release-health.ts record"),
  );
  const upload = steps.findIndex(
    (step: unknown) =>
      isRecord(step) &&
      typeof step["run"] === "string" &&
      step["run"].includes('release upload "$RELEASE_REF"'),
  );
  const mint = steps.findIndex(
    (step: unknown) => isRecord(step) && step["id"] === "record-token",
  );
  expect(window["environment"]).toBe("release-app");
  expect(upload).toBeGreaterThanOrEqual(0);
  expect(mint).toBeGreaterThan(upload);
  expect(persistence).toBeGreaterThan(mint);
  const persist = steps.at(persistence);
  if (!isRecord(persist)) {
    throw new TypeError("private persistence step required");
  }
  expect(persist["continue-on-error"]).not.toBe(true);
  expect(persist["if"]).toBeUndefined();
  expect(runs(window)).toContain(
    '--record "$RUNNER_TEMP/private-release-health.json"',
  );
  const publicUpload = steps.at(upload);
  if (!isRecord(publicUpload)) {
    throw new TypeError("public upload step required");
  }
  expect(publicUpload["if"]).toBeUndefined();
  expect(publicUpload["run"]).not.toContain("private-release-health.json");
});

test("private record access follows the configured deployment repository", () => {
  const { jobs } = workflow("release-health.yml");
  const found = job(jobs, "window");
  const steps = found["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("window requires steps");
  }
  const token = steps.find(
    (step: unknown) => isRecord(step) && step["id"] === "record-token",
  );
  if (!isRecord(token)) {
    throw new TypeError("record token required");
  }
  expect(token["with"]).toHaveProperty(
    "repositories",
    `\${{ vars.STAGING_DEPLOY_REPOSITORY }}`,
  );
  const persist = steps.find(
    (step: unknown) =>
      isRecord(step) &&
      typeof step["run"] === "string" &&
      step["run"].includes("scripts/release-health.ts record"),
  );
  if (!isRecord(persist)) {
    throw new TypeError("record persistence required");
  }
  expect(persist["env"]).toHaveProperty(
    "RECORD_STORE",
    `\${{ github.repository_owner }}/\${{ vars.STAGING_DEPLOY_REPOSITORY }}`,
  );
});

const stepRun = (found: Record<string, unknown>, name: string) => {
  const steps = Array.isArray(found["steps"]) ? found["steps"] : [];
  const step = steps.find(
    (candidate: unknown) => isRecord(candidate) && candidate["name"] === name,
  );
  if (!isRecord(step) || typeof step["run"] !== "string") {
    throw new TypeError(`missing step ${name}`);
  }
  return step["run"];
};

test("the health window starts only after the release is published", () => {
  const { jobs } = workflow("release.yml");
  expect(job(jobs, "dispatch-release-health")["needs"]).toContain(
    "publish-release",
  );
  expect(job(jobs, "dispatch-release-health")["if"]).toBeUndefined();
});

test("a failed or cancelled health run does not block a new dispatch", () => {
  const { jobs } = workflow("release.yml");
  const run = stepRun(
    job(jobs, "dispatch-release-health"),
    "Dispatch release-health.yml",
  );
  const filter = /'(any\(\.\[\]\.workflow_runs\[\];[^']+)'/u.exec(run)?.at(1);
  if (filter === undefined) {
    throw new TypeError("de-duplication filter required");
  }
  const title = "Release health v1.2.3";
  const dispatched = (
    workflowRuns: {
      display_title: string;
      status: string;
      conclusion: string | null;
    }[],
  ) =>
    Bun.spawnSync({
      cmd: ["jq", "-e", "--arg", "title", title, filter],
      stdin: new TextEncoder().encode(
        JSON.stringify([{ workflow_runs: workflowRuns }]),
      ),
    }).exitCode === 0;

  const other = { display_title: "Release health v1.2.2" };
  expect(
    dispatched([{ ...other, status: "completed", conclusion: "success" }]),
  ).toBe(false);
  for (const conclusion of ["failure", "cancelled", "timed_out"]) {
    expect(
      dispatched([{ display_title: title, status: "completed", conclusion }]),
      conclusion,
    ).toBe(false);
  }
  expect(
    dispatched([
      { display_title: title, status: "completed", conclusion: "success" },
    ]),
  ).toBe(true);
  for (const status of ["queued", "in_progress", "waiting"]) {
    expect(
      dispatched([{ display_title: title, status, conclusion: null }]),
      status,
    ).toBe(true);
  }
});

describe("release lookup right after publication", () => {
  const lookup = (answers: string[]) => {
    const { jobs } = workflow("release-health.yml");
    const run = stepRun(
      job(jobs, "window"),
      "Resolve the release and its predecessor",
    );
    const end = run.indexOf(
      `bash "$GH_RETRY_SCRIPT" api --paginate --slurp "repos/\${GITHUB_REPOSITORY}/releases?per_page=100"`,
    );
    if (end === -1) {
      throw new TypeError("release list lookup required");
    }
    const root = mkdtempSync(path.join(tmpdir(), "release-lookup-"));
    try {
      // Each answer is "<exit> <http status> <published_at>".
      writeFileSync(path.join(root, "answers"), `${answers.join("\n")}\n`);
      writeFileSync(
        path.join(root, "gh-retry.sh"),
        `set -euo pipefail
answer=$(head -n 1 "$ANSWERS"); tail -n +2 "$ANSWERS" > "$ANSWERS.next"; mv "$ANSWERS.next" "$ANSWERS"
echo "$*" >> "$CALLS"
read -r code http published <<< "$answer"
if ((code != 0)); then printf '%s -1\\n' "$http" > "$GH_RETRY_STATUS_FILE"; exit "$code"; fi
printf '%s\\n' "\${published#-}"
`,
      );
      mkdirSync(path.join(root, "bin"));
      writeFileSync(path.join(root, "bin/sleep"), "#!/bin/sh\nexit 0\n");
      chmodSync(path.join(root, "bin/sleep"), 0o755);
      const result = Bun.spawnSync({
        cmd: [
          "bash",
          "-c",
          `${run.slice(0, end)}\nprintf 'published=%s\\n' "$published_at"`,
        ],
        env: {
          PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
          RELEASE_REF: "v1.2.3",
          GITHUB_REPOSITORY: "example/repo",
          RUNNER_TEMP: root,
          GH_RETRY_SCRIPT: path.join(root, "gh-retry.sh"),
          ANSWERS: path.join(root, "answers"),
          CALLS: path.join(root, "calls"),
        },
      });
      const log = readFileSync(path.join(root, "calls"), "utf-8").trim();
      const calls = sourceLineNumber(log, log.length);
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
        calls,
      };
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  };

  test("waits out a 404 and a draft until the release is published", () => {
    const result = lookup(["1 404 -", "0 200 -", "0 200 2026-12-01T04:16:41Z"]);
    expect(result.exitCode).toBe(0);
    expect(result.calls).toBe(3);
    expect(result.stdout).toContain("published=2026-12-01T04:16:41Z");
  });

  test("fails at once on any other lookup error", () => {
    const result = lookup(["1 401 -", "0 200 2026-12-01T04:16:41Z"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.calls).toBe(1);
  });

  test("gives up after a bounded number of lookups", () => {
    const result = lookup(Array.from({ length: 8 }, () => "1 404 -"));
    expect(result.exitCode).not.toBe(0);
    expect(result.calls).toBe(6);
    expect(result.stdout).toContain("is not a published release");
  });
});

test.each([
  [
    "release.yml",
    "release-health-gate",
    "Refuse while the previous release is not healthy",
  ],
  ["release-health.yml", "window", "Resolve the release and its predecessor"],
] as const)(
  "%s finds a predecessor behind the first page of releases",
  (file, jobName, stepName) => {
    const reads = stepRun(job(workflow(file).jobs, jobName), stepName)
      .split("\n")
      .filter((line) => line.includes("/releases?per_page=100"));
    expect(reads).toHaveLength(1);
    const release = (tag: string, prerelease: boolean) => ({
      tag_name: tag,
      draft: false,
      prerelease,
      published_at: "2026-12-01T00:00:00Z",
      assets: [],
    });
    const root = mkdtempSync(path.join(tmpdir(), "release-pages-"));
    try {
      mkdirSync(path.join(root, "scripts"));
      writeFileSync(
        path.join(root, "pages.json"),
        JSON.stringify([
          Array.from({ length: 100 }, (_, index) =>
            release(`v1.2.0-rc.${String(index)}`, true),
          ),
          [release("v1.1.0", false)],
        ]),
      );
      writeFileSync(
        path.join(root, "scripts/gh-retry.sh"),
        `if [[ "$*" == *"--paginate --slurp"* ]]; then cat pages.json; else jq '.[0]' pages.json; fi\n`,
      );
      const probe = Bun.spawnSync({
        cmd: ["bash", "-c", `set -euo pipefail\n${reads.join("\n")}`],
        cwd: root,
        env: {
          PATH: process.env["PATH"] ?? "",
          GH_RETRY_SCRIPT: "scripts/gh-retry.sh",
          GITHUB_REPOSITORY: "example/repo",
          RUNNER_TEMP: root,
        },
      });
      expect(probe.exitCode).toBe(0);
      const releases: unknown = JSON.parse(
        readFileSync(path.join(root, "releases.json"), "utf-8"),
      );
      expect(previousRelease("v1.2.0", releases)?.tag).toBe("v1.1.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

type RuntimeAnswer = {
  result: "success" | "failure" | "cancelled";
  step: "success" | "skipped";
  count: number;
  /**
   * When the step asks, in seconds. A sleep moves the clock to the next entry,
   * so a test names the moments that decide instead of playing every poll.
   */
  polls?: readonly number[];
  /** Seconds until the dispatch itself returns. */
  dispatchSeconds?: number;
  /** Seconds the job waits for its runner. */
  queuedSeconds?: number;
  /** Seconds the check itself then runs. */
  runningSeconds?: number;
  /** The job ends while it still waits: every step of its own is skipped. */
  neverStarted?: boolean;
};

/** Runs the workflow's own polling step against a scripted answer. */
const verifyRuntime = ({
  result,
  step,
  count,
  polls = [0],
  dispatchSeconds = 0,
  queuedSeconds = 0,
  runningSeconds = 0,
  neverStarted = false,
}: RuntimeAnswer) => {
  const window = job(workflow("release-health.yml").jobs, "window");
  const root = mkdtempSync(path.join(tmpdir(), "release-runtime-"));
  try {
    mkdirSync(path.join(root, "scripts"));
    writeFileSync(
      path.join(root, "scripts/gh-dispatch-workflow.sh"),
      `printf "%s" "$4" > title
echo $(( $(cat clock) + ${String(dispatchSeconds)} )) > clock.next && mv clock.next clock
`,
    );
    const [firstPoll = 0, ...laterPolls] = polls;
    writeFileSync(path.join(root, "clock"), `${firstPoll}\n`);
    writeFileSync(path.join(root, "later-polls"), `${laterPolls.join(" ")}\n`);
    writeFileSync(path.join(root, "output"), "");
    writeFileSync(
      path.join(root, "retry.sh"),
      `set -eu
now=$(cat clock)
if (( now < QUEUED_SECONDS )); then phase=queued
elif (( now < QUEUED_SECONDS + RUNNING_SECONDS )); then phase=running
else phase=completed; fi
if [[ "$2" == */jobs ]]; then
  jq -n --arg phase "$phase" --arg step "$STEP" --arg result "$RESULT" --arg never "$NEVER_STARTED" '
    def own($status; $conclusion): [{name:"Checkout",status:$status,conclusion:$conclusion}];
    {jobs:[{conclusion:(if $phase == "completed" then $result else null end),
      steps:([{name:"Set up job",status:"completed",conclusion:"success"}] +
        if $phase == "queued" then [{name:"Set up runner",status:"in_progress",conclusion:null}] + own("pending"; null)
        elif $phase == "running" then [{name:"Set up runner",status:"completed",conclusion:"success"}] + own("in_progress"; null)
        elif $never == "true" then own("completed"; "skipped") + [{name:"Verify release runtime",status:"completed",conclusion:"skipped"},{name:"Complete job",status:"completed",conclusion:"success"}]
        else own("completed"; "success") + [{name:"Verify release runtime",status:"completed",conclusion:$step}] end)}]}'
else
  jq -n --arg title "$(cat title)" --arg phase "$phase" --arg result "$RESULT" --argjson count "$COUNT" '
    {workflow_runs:[range($count) | {id:123,display_title:$title,head_branch:"main",event:"workflow_dispatch",
      status:(if $phase == "completed" then "completed" else "in_progress" end),
      conclusion:(if $phase == "completed" then $result else null end)}]}'
fi
`,
    );
    // One clock for the step and its answers: only a sleep moves it.
    writeFileSync(path.join(root, "date"), "#!/bin/sh\ncat clock\n", {
      mode: 0o755,
    });
    writeFileSync(
      path.join(root, "sleep"),
      `#!/usr/bin/env bash
read -r next later < later-polls
if [[ -z "$next" ]]; then
  touch asked-again
  exit 1
fi
echo "$next" > clock
echo "$later" > later-polls
`,
      { mode: 0o755 },
    );
    const probe = Bun.spawnSync({
      cmd: ["bash", "-c", stepRun(window, "Verify the deployed runtime")],
      cwd: root,
      env: {
        PATH: `${root}:${process.env["PATH"] ?? ""}`,
        GH_RETRY_SCRIPT: path.join(root, "retry.sh"),
        GITHUB_OUTPUT: path.join(root, "output"),
        GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "2",
        STORE: "example/store",
        RESULT: result,
        STEP: step,
        COUNT: String(count),
        QUEUED_SECONDS: String(queuedSeconds),
        RUNNING_SECONDS: String(runningSeconds),
        NEVER_STARTED: String(neverStarted),
      },
    });
    return {
      verified: probe.exitCode === 0,
      output: readFileSync(path.join(root, "output"), "utf-8"),
      /** The step wanted to go on after its last scripted poll. */
      unfinished: existsSync(path.join(root, "asked-again")),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const NOT_STARTED = "reason=not_started\n";
const FOREVER_SECONDS = 24 * 60 * 60;
const QUEUE_LIMIT_SECONDS = 45 * 60;
const RUNNING_LIMIT_SECONDS = 3 * 60;

test("only the requested successful runtime step can clear the release check", () => {
  const window = job(workflow("release-health.yml").jobs, "window");
  expect(stepRun(window, "Evaluate the release")).toContain(
    '--runtime "$RUNTIME_OUTCOME"',
  );
  expect(window["steps"]).toContainEqual(
    expect.objectContaining({
      id: "evaluate",
      env: expect.objectContaining({
        RUNTIME_OUTCOME: `\${{ steps.runtime.outputs.reason || steps.runtime.outcome }}`,
      }),
    }),
  );
  for (const [result, step, count] of [
    ["success", "success", 1],
    ["failure", "success", 1],
    ["success", "skipped", 1],
    ["success", "success", 2],
  ] as const) {
    const answer = verifyRuntime({ result, step, count });
    expect(answer.verified).toBe(
      result === "success" && step === "success" && count === 1,
    );
    expect(answer).toMatchObject({ output: "", unfinished: false });
  }
});

test.each([
  ["success", true],
  ["failure", false],
] as const)(
  "waiting for a runner does not use up the time of the check (%s)",
  (result, verified) => {
    const queuedSeconds = QUEUE_LIMIT_SECONDS - 10;
    const started = queuedSeconds + 5;
    expect(
      verifyRuntime({
        result,
        step: "success",
        count: 1,
        polls: [0, queuedSeconds - 5, started, started + 60],
        queuedSeconds,
        runningSeconds: 60,
      }),
    ).toEqual({ verified, output: "", unfinished: false });
  },
);

test.each([
  [
    "it waits until the limit",
    {
      result: "success",
      polls: [0, QUEUE_LIMIT_SECONDS],
      queuedSeconds: FOREVER_SECONDS,
      count: 1,
    },
  ],
  [
    "the dispatch took part of the limit",
    {
      result: "success",
      dispatchSeconds: 5 * 60,
      polls: [0, QUEUE_LIMIT_SECONDS],
      queuedSeconds: FOREVER_SECONDS,
      count: 1,
    },
  ],
  [
    "it never shows up",
    { result: "success", polls: [0, QUEUE_LIMIT_SECONDS], count: 0 },
  ],
  [
    "it is cancelled while it waits",
    { result: "cancelled", neverStarted: true, count: 1 },
  ],
] as const)("a check that never got a runner says so: %s", (_, answer) => {
  expect(verifyRuntime({ step: "success", ...answer })).toEqual({
    verified: false,
    output: NOT_STARTED,
    unfinished: false,
  });
});

test("a waiting check is given its whole limit", () => {
  expect(
    verifyRuntime({
      result: "success",
      step: "success",
      count: 1,
      polls: [0, QUEUE_LIMIT_SECONDS - 1],
      queuedSeconds: FOREVER_SECONDS,
    }),
  ).toEqual({ verified: false, output: "", unfinished: true });
});

test("a check that hangs is unverified once its own limit is over", () => {
  const started = 10 * 60;
  const hanging = {
    result: "success",
    step: "success",
    count: 1,
    queuedSeconds: started,
    runningSeconds: FOREVER_SECONDS,
  } as const;
  const lastPoll = started + RUNNING_LIMIT_SECONDS;
  expect(
    verifyRuntime({ ...hanging, polls: [started, lastPoll - 1] }).unfinished,
  ).toBe(true);
  expect(
    verifyRuntime({ ...hanging, polls: [started, lastPoll - 1, lastPoll] }),
  ).toEqual({ verified: false, output: "", unfinished: false });
});

test("the longest wait and check fit the limits of the step and the job", () => {
  const limits = v.parse(
    v.looseObject({
      "timeout-minutes": v.number(),
      steps: v.array(
        v.looseObject({
          name: v.optional(v.string()),
          "timeout-minutes": v.optional(v.number(), 0),
        }),
      ),
    }),
    job(workflow("release-health.yml").jobs, "window"),
  );
  const step = limits.steps.find(
    ({ name }) => name === "Verify the deployed runtime",
  );
  const stepMinutes = step?.["timeout-minutes"] ?? 0;
  expect(stepMinutes * 60).toBeGreaterThan(
    QUEUE_LIMIT_SECONDS + RUNNING_LIMIT_SECONDS,
  );
  // The token the step polls with lives for an hour.
  expect(stepMinutes).toBeLessThan(60);
  expect(limits["timeout-minutes"]).toBeGreaterThanOrEqual(
    limits.steps.reduce((sum, entry) => sum + entry["timeout-minutes"], 0),
  );
});
