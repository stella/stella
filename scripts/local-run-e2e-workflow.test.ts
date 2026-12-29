import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import { evaluate } from "./github-expression";

const WORKFLOW_URL = new URL(
  "../.github/workflows/local-run-e2e.yml",
  import.meta.url,
);
const RETRY_URL = new URL("retry.sh", import.meta.url);

// A slow but healthy mirror install takes up to about 310 s; an attempt
// deadline at or below that kills installs that would have finished.
const SLOW_HEALTHY_INSTALL_SECONDS = 310;
const INSTALL_HEADROOM = 1.3;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const jobNamed = async (id: string): Promise<Record<string, unknown>> => {
  const workflow: unknown = Bun.YAML.parse(await Bun.file(WORKFLOW_URL).text());
  const jobs =
    isRecord(workflow) && isRecord(workflow["jobs"]) ? workflow["jobs"] : {};
  return isRecord(jobs[id]) ? jobs[id] : {};
};

const stepNamed = (job: Record<string, unknown>, name: string) => {
  const steps = Array.isArray(job["steps"]) ? job["steps"] : [];
  const step: unknown = steps.find(
    (candidate: unknown) => isRecord(candidate) && candidate["name"] === name,
  );
  if (!isRecord(step)) {
    throw new Error(`${name} step not found`);
  }
  return step;
};

const installStep = async () =>
  stepNamed(await jobNamed("stand-in"), "Install desktop build libraries");

type AptAttempt = {
  readonly command: "update" | "install";
  readonly seconds: number;
  readonly killAfterSeconds: number;
};

const ATTEMPT_PATTERN =
  /^\s*bash scripts\/retry\.sh sudo timeout --kill-after=(\d+)s (\d+)s\s+apt-get "\$\{apt_options\[@\]\}" (update|install)\b/u;

const aptAttempts = (run: string): AptAttempt[] =>
  run
    .replaceAll("\\\n", " ")
    .split("\n")
    .filter((line) => /\bapt-get\b/u.test(line))
    .map((line) => {
      const match = ATTEMPT_PATTERN.exec(line);
      const command = match?.[3];
      if (match === null || (command !== "update" && command !== "install")) {
        throw new Error(`apt-get call without an attempt deadline: ${line}`);
      }
      return {
        command,
        seconds: Number(match[2]),
        killAfterSeconds: Number(match[1]),
      };
    });

// retry.sh's own defaults, read from the script so the deadline arithmetic
// cannot drift from what it actually does.
const retryDefault = (script: string, name: string): string => {
  const match = new RegExp(`\\$\\{${name}:-([^}]*)\\}`, "u").exec(script);
  if (match?.[1] === undefined) {
    throw new Error(`retry.sh default for ${name} not found`);
  }
  return match[1];
};

type RetryPolicy = {
  readonly attempts: number;
  readonly pauseSeconds: number;
};

const retryPolicy = async (
  env: Record<string, unknown>,
): Promise<RetryPolicy> => {
  const script = await Bun.file(RETRY_URL).text();
  // A step override wins over retry.sh's default, as it does at run time.
  const setting = (name: string): string => {
    const value = env[name];
    return typeof value === "string" || typeof value === "number"
      ? String(value)
      : retryDefault(script, name);
  };
  const attempts = Number(setting("RETRY_ATTEMPTS"));
  const delays = setting("RETRY_DELAYS_SECONDS")
    .trim()
    .split(/\s+/u)
    .map(Number);
  let pauseSeconds = 0;
  // retry.sh pauses after every attempt but the last, repeating the final
  // delay once the list runs out.
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    pauseSeconds += delays[Math.min(attempt, delays.length) - 1] ?? 0;
  }
  return { attempts, pauseSeconds };
};

describe("local run workflow desktop library install", () => {
  test("bounds every apt attempt so a retry can follow it", async () => {
    const attempts = aptAttempts(String((await installStep())["run"]));
    expect(attempts.map(({ command }) => command)).toEqual([
      "update",
      "install",
    ]);
  });

  test("the install deadline leaves room for a slow but healthy mirror", async () => {
    const install = aptAttempts(String((await installStep())["run"])).find(
      ({ command }) => command === "install",
    );
    expect(install?.seconds).toBeGreaterThanOrEqual(
      SLOW_HEALTHY_INSTALL_SECONDS * INSTALL_HEADROOM,
    );
  });

  test("the step deadline covers every attempt and pause of every apt call", async () => {
    const step = await installStep();
    const env = isRecord(step["env"]) ? step["env"] : {};
    const { attempts, pauseSeconds } = await retryPolicy(env);
    const worstSeconds = aptAttempts(String(step["run"])).reduce(
      (total, { seconds, killAfterSeconds }) =>
        total + attempts * (seconds + killAfterSeconds) + pauseSeconds,
      0,
    );
    expect(Number(step["timeout-minutes"])).toBe(Math.ceil(worstSeconds / 60));
  });
});

const filledValue = v.union([v.string(), v.number()]);

/** Fills in the expressions of `source` as GitHub does. */
const filledIn = (source: string, values: Record<string, string | number>) =>
  source.replaceAll(/\$\{\{(.*?)\}\}/gu, (_match, expression: string) =>
    String(v.parse(filledValue, evaluate(expression, { values }))),
  );

/** What the suite's job does for a set; GitHub leaves it empty without a caller. */
const runOf = async (set: string) => {
  const job = await jobNamed("local-runs");
  const { matrix } = v.parse(
    v.object({ matrix: v.object({ part: v.string() }) }),
    job["strategy"],
  );
  const parts = v.parse(
    v.array(v.number()),
    evaluate(matrix.part, { values: { "inputs.set": set } }),
  );
  const command = String(stepNamed(job, "Run local run browser suite")["run"]);
  const upload = stepNamed(job, "Upload the part's report for the verdict");
  return {
    parts,
    command: filledIn(command, {
      "inputs.set": set,
      "matrix.part": 1,
      "strategy.job-total": parts.length,
    }),
    // A part whose scenarios failed leaves its report too.
    reports: evaluate(String(upload["if"]), {
      values: { "inputs.set": set, "steps.suite.outcome": "failure" },
      status: { cancelled: false },
    }),
  };
};

describe("the sets of the local run suite", () => {
  test("a pull request or a push runs one part that judges the list itself", async () => {
    const { parts, command, reports } = await runOf("");
    expect(parts).toEqual([1]);
    expect(command).toContain("--shard=1/1");
    // A reporter named here would replace the config's, and its verdict.
    expect(command).not.toContain("--reporter");
    expect(reports).toBe(false);
  });

  test("the full set runs in parts that only report", async () => {
    const { parts, command, reports } = await runOf("full");
    expect(parts.length).toBeGreaterThan(1);
    expect(parts).toEqual(parts.map((_part, index) => index + 1));
    expect(command).toContain(`--shard=1/${String(parts.length)}`);
    expect(command).toContain("--reporter=list,blob");
    expect(reports).toBe(true);
  });

  test("the parts share one build of the stand-in computer", async () => {
    expect((await jobNamed("local-runs"))["needs"]).toBe("stand-in");
    expect((await jobNamed("stand-in"))["strategy"]).toBeUndefined();
  });
});

const REPO_ROOT = path.resolve(import.meta.dir, "..");

/** Where a message to the member's computer passes, from composer to queue. */
const SEND_PATH = [
  "apps/api/src/handlers/chat/chat-schema.ts",
  "apps/api/src/handlers/chat/offline-hold.ts",
  "apps/api/src/handlers/chat/queue/chat-queue-drain.ts",
  "apps/api/src/handlers/chat/send-message.ts",
  "apps/web/src/features/chat/hooks/use-chat-session.ts",
  "apps/web/src/routes/_protected.chat/-components/chat-thread.page.tsx",
  "apps/web/src/routes/_protected.chat_.new.tsx",
  "packages/api-contract/src/chat-message-content.ts",
];

// The rest of the product runs in every suite; only what is about chats or
// local runs belongs to this one. By name and not by import, so that nothing
// hides behind a re-export, a type or a worker.
const SURFACE = /chat|local-run|desktop-runner/iu;
const NOT_RUN =
  /\.(?:test|tear)\.tsx?$|\/__fixtures__\/|^apps\/api\/src\/mcp\/generated\//u;

const surfaceFiles = () =>
  [
    "apps/api/src",
    "apps/web/src",
    "packages/api-contract/src",
    "packages/*chat*/src",
  ]
    .flatMap((directory) => [
      ...new Bun.Glob(`${directory}/**/*.{ts,tsx}`).scanSync(REPO_ROOT),
    ])
    .filter((file) => SURFACE.test(file) && !NOT_RUN.test(file))
    .toSorted();

/** The files a path filter leaves out; its last matching pattern decides. */
const leftOutBy = (paths: readonly string[], files: readonly string[]) => {
  const rules = paths.map((pattern) => ({
    glob: new Bun.Glob(pattern.replace(/^!/u, "")),
    included: !pattern.startsWith("!"),
  }));
  return files.filter(
    (file) => rules.findLast(({ glob }) => glob.match(file))?.included !== true,
  );
};

const triggerAndJobs = async () =>
  v.parse(
    v.object({
      on: v.object({
        pull_request: v.object({ paths: v.array(v.string()) }),
      }),
      jobs: v.record(v.string(), v.unknown()),
    }),
    Bun.YAML.parse(await Bun.file(WORKFLOW_URL).text()),
  );

const pullRequestPaths = async () =>
  (await triggerAndJobs()).on.pull_request.paths;

describe("the pull requests that run the local run suite", () => {
  test("change a file about chats or local runs", async () => {
    const files = surfaceFiles();
    expect(SEND_PATH.filter((file) => !files.includes(file))).toEqual([]);
    expect(leftOutBy(await pullRequestPaths(), files)).toEqual([]);
  });

  test("change an action or a script its steps call", async () => {
    const steps = JSON.stringify((await triggerAndJobs()).jobs);
    const called = [...steps.matchAll(/\.\/(\.github\/actions\/[\w-]+)/gu)].map(
      ([, action]) => `${String(action)}/action.yml`,
    );
    const scripts = [
      ...steps.matchAll(/(?<!\/)\bscripts\/[\w/-]+\.(?:sh|ts)\b/gu),
    ].map(([script]) => script);
    expect(called.length).toBeGreaterThan(0);
    expect(scripts.length).toBeGreaterThan(0);
    expect(
      leftOutBy(await pullRequestPaths(), [
        ...new Set([...called, ...scripts]),
      ]),
    ).toEqual([]);
  });

  test("change more than a test, a fixture or the rest of the product", async () => {
    const files = [
      "apps/api/src/handlers/chat/offline-hold.test.ts",
      "apps/api/src/handlers/invoices/get.ts",
      "apps/web/src/components/chat/__fixtures__/answer.json",
    ];
    expect(leftOutBy(await pullRequestPaths(), files)).toEqual(files);
  });
});
