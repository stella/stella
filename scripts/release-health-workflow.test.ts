import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { RELEASE_HEALTH_ASSET } from "./release-health";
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
      `bash "$GH_RETRY_SCRIPT" api "repos/\${GITHUB_REPOSITORY}/releases?per_page=100"`,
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

test("only the requested successful runtime step can clear the release check", () => {
  const { jobs } = workflow("release-health.yml");
  const window = job(jobs, "window");
  const run = stepRun(window, "Verify the deployed runtime");
  expect(stepRun(window, "Evaluate the release")).toContain(
    '--runtime "$RUNTIME_OUTCOME"',
  );
  expect(window["steps"]).toContainEqual(
    expect.objectContaining({
      id: "evaluate",
      env: expect.objectContaining({
        RUNTIME_OUTCOME: `\${{ steps.runtime.outcome }}`,
      }),
    }),
  );
  const root = mkdtempSync(path.join(tmpdir(), "release-runtime-"));
  try {
    mkdirSync(path.join(root, "scripts"));
    writeFileSync(
      path.join(root, "scripts/gh-dispatch-workflow.sh"),
      'printf "%s" "$4" > title\n',
    );
    writeFileSync(
      path.join(root, "retry.sh"),
      `set -eu
if [[ "$2" == */jobs ]]; then
  jq -n --arg step "$STEP" '{jobs:[{conclusion:"success",steps:[{name:"Verify release runtime",conclusion:$step}]}]}'
else
  jq -n --arg title "$(cat title)" --arg result "$RESULT" --argjson count "$COUNT" '{workflow_runs:[range($count) | {id:123,display_title:$title,head_branch:"main",event:"workflow_dispatch",status:"completed",conclusion:$result}]}'
fi
`,
    );
    writeFileSync(path.join(root, "sleep"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    for (const [result, step, count] of [
      ["success", "success", "1"],
      ["failure", "success", "1"],
      ["success", "skipped", "1"],
      ["success", "success", "0"],
      ["success", "success", "2"],
    ] as const) {
      const probe = Bun.spawnSync({
        cmd: ["bash", "-c", run],
        cwd: root,
        env: {
          PATH: `${root}:${process.env["PATH"] ?? ""}`,
          GH_RETRY_SCRIPT: path.join(root, "retry.sh"),
          GITHUB_RUN_ID: "1",
          GITHUB_RUN_ATTEMPT: "2",
          STORE: "example/store",
          RESULT: result,
          STEP: step,
          COUNT: count,
        },
      });
      expect(probe.exitCode === 0).toBe(
        result === "success" && step === "success" && count === "1",
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
