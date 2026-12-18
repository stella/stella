import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as v from "valibot";

// A step deadline shorter than retry.sh's own envelope silently removes the
// later attempts. Every bounded step that wraps retry.sh must fit all attempts.
const MIN_SECONDS_PER_ATTEMPT = 15;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_DELAYS = "15 45";

// An attempt with a deadline can last that long, plus what retry.sh gives it
// to clean up, plus a second of rounding on each of the two.
const STOP_GRACE_SECONDS = Number(
  /^STOP_GRACE_SECONDS=(\d+)$/mu
    .exec(readFileSync(new URL("retry.sh", import.meta.url), "utf-8"))
    ?.at(1),
);
const ATTEMPT_OVERRUN_SECONDS = STOP_GRACE_SECONDS + 2;
const PREFETCH_SCRIPT = "prefetch-comparison-objects.sh";
// merge-target-base.sh retries one fetch itself, under the step's environment.
const RETRY_INVOCATION =
  /(?:\bbash|"\$BASH")\s+"?(?:[^\s"]*(?:(?<!gh-)retry\.sh|merge-target-base\.sh)|\$\{?(?:NETWORK|CI)_RETRY_SCRIPT\}?)(?=["\s]|$)/gu;
const retryInvocations = (run: string) =>
  [...run.matchAll(RETRY_INVOCATION)].length;

const envSchema = v.optional(
  v.record(v.string(), v.union([v.string(), v.number(), v.boolean()])),
);
const stepSchema = v.object({
  name: v.optional(v.string()),
  run: v.optional(v.string()),
  uses: v.optional(v.string()),
  env: envSchema,
  "timeout-minutes": v.optional(v.union([v.number(), v.string()])),
});
type Step = v.InferOutput<typeof stepSchema>;
const matrixLegSchema = v.record(v.string(), v.unknown());
type MatrixLeg = v.InferOutput<typeof matrixLegSchema>;
const fileSchema = v.object({
  env: envSchema,
  jobs: v.optional(
    v.record(
      v.string(),
      v.object({
        env: envSchema,
        "timeout-minutes": v.optional(v.union([v.number(), v.string()])),
        steps: v.optional(v.array(stepSchema)),
        strategy: v.optional(
          v.object({
            matrix: v.optional(
              v.union([
                v.string(),
                v.object({
                  include: v.optional(
                    v.union([v.string(), v.array(matrixLegSchema)]),
                  ),
                }),
              ]),
            ),
          }),
        ),
      }),
    ),
  ),
  runs: v.optional(v.object({ steps: v.optional(v.array(stepSchema)) })),
});

type Env = Record<string, string | number | boolean>;
type BoundedStep = {
  where: string;
  step: Step;
  env: Env;
  /** The job's own limit, which ends a step that may run longer. */
  jobMinutes?: number | undefined;
};

// A deadline may name one matrix value; each `include` leg is then checked
// with its own value. Any other expression stays unreadable, so it fails.
const MATRIX_DEADLINE = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/u;
const deadlineLegs = (
  bounded: BoundedStep,
  legs: readonly MatrixLeg[],
): BoundedStep[] => {
  const timeout = bounded.step["timeout-minutes"];
  const key =
    typeof timeout === "string"
      ? MATRIX_DEADLINE.exec(timeout)?.at(1)
      : undefined;
  if (key === undefined || legs.length === 0) {
    return [bounded];
  }
  return legs.map((leg, index) => {
    const value = leg[key];
    return {
      ...bounded,
      where: `${bounded.where} [matrix leg ${String(index + 1)}]`,
      step: {
        ...bounded.step,
        "timeout-minutes":
          typeof value === "number" || typeof value === "string"
            ? value
            : "missing",
      },
    };
  });
};

const root = new URL("../.github/", import.meta.url);

// A step that uses a local composite action spends its deadline on every
// command of that action.
const LOCAL_ACTION = /^\.\/\.github\/(actions\/[\w-]+)$/u;
const withActionCommands = (step: Step): Step => {
  const action = LOCAL_ACTION.exec(step.uses ?? "")?.at(1);
  if (action === undefined) {
    return step;
  }
  const { runs } = v.parse(
    fileSchema,
    Bun.YAML.parse(
      readFileSync(new URL(`${action}/action.yml`, root), "utf-8"),
    ),
  );
  const steps = runs?.steps ?? [];
  return {
    ...step,
    run: steps.map(({ run }) => run ?? "").join("\n"),
    env: Object.assign({}, step.env, ...steps.map(({ env }) => env ?? {})),
  };
};

const retrySteps = (): BoundedStep[] => {
  const files = [
    ...readdirSync(new URL("workflows/", root))
      .filter((name) => /\.ya?ml$/u.test(name))
      .map((name) => `workflows/${name}`),
    ...readdirSync(new URL("actions/", root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) =>
        ["action.yml", "action.yaml"]
          .map((name) => `actions/${entry.name}/${name}`)
          .filter((path) => existsSync(new URL(path, root))),
      ),
  ];
  const found: BoundedStep[] = [];
  for (const path of files) {
    const parsed = v.parse(
      fileSchema,
      Bun.YAML.parse(readFileSync(new URL(path, root), "utf-8")),
    );
    const groups: {
      where: string;
      env: Env;
      steps: Step[];
      legs: readonly MatrixLeg[];
      jobMinutes?: number | undefined;
    }[] = [
      ...Object.entries(parsed.jobs ?? {}).map(([id, job]) => {
        const matrix = job.strategy?.matrix;
        return {
          where: `${path} ${id}`,
          env: { ...parsed.env, ...job.env },
          steps: job.steps ?? [],
          jobMinutes:
            typeof job["timeout-minutes"] === "number"
              ? job["timeout-minutes"]
              : undefined,
          legs:
            typeof matrix === "object" && Array.isArray(matrix.include)
              ? matrix.include
              : [],
        };
      }),
      { where: path, env: {}, steps: parsed.runs?.steps ?? [], legs: [] },
    ];
    for (const group of groups) {
      for (const step of group.steps.map(withActionCommands)) {
        if (
          step.run?.includes("retry.sh") ||
          retryInvocations(step.run ?? "") > 0
        ) {
          found.push(
            ...deadlineLegs(
              {
                where: `${group.where} "${step.name ?? step.run ?? ""}"`,
                step,
                env: { ...group.env, ...step.env },
                jobMinutes: group.jobMinutes,
              },
              group.legs,
            ),
          );
        }
      }
    }
  }
  return found;
};

const boundedRetrySteps = () =>
  retrySteps().filter(({ step }) => step["timeout-minutes"] !== undefined);

const runsPrefetch = ({ step }: BoundedStep) =>
  new RegExp(`bash"?\\s+"?[^\\s"]*${PREFETCH_SCRIPT}`, "u").test(
    (step.run ?? "").replaceAll('"$BASH"', "bash"),
  );

const attemptDeadline = (env: Env) => {
  const value = env["RETRY_ATTEMPT_TIMEOUT_SECONDS"];
  return value === undefined ? undefined : Number(value);
};

const retryEnvelopeViolation = ({
  where,
  step,
  env,
  jobMinutes = Number.POSITIVE_INFINITY,
}: BoundedStep) => {
  const attempts = Number(env["RETRY_ATTEMPTS"] ?? DEFAULT_ATTEMPTS);
  const delays = String(env["RETRY_DELAYS_SECONDS"] ?? DEFAULT_DELAYS)
    .trim()
    .split(/\s+/u)
    .map(Number);
  let sleeps = 0;
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    sleeps += delays[Math.min(attempt, delays.length) - 1] ?? 0;
  }
  // Without an attempt deadline only a floor is known; with one, the longest
  // run of every retried command in the step is.
  const attemptTimeout = attemptDeadline(env);
  const needed =
    attemptTimeout === undefined
      ? sleeps + attempts * MIN_SECONDS_PER_ATTEMPT
      : Math.max(1, retryInvocations(step.run ?? "")) *
        (sleeps + attempts * (attemptTimeout + ATTEMPT_OVERRUN_SECONDS));
  const deadline = Math.min(Number(step["timeout-minutes"]), jobMinutes) * 60;
  return deadline >= needed
    ? undefined
    : `${where}: ${deadline}s deadline < ${needed}s retry envelope`;
};

test("every bounded step that wraps retry.sh fits all of its attempts", () => {
  const steps = boundedRetrySteps();
  // Composite installs no longer retry; the invariant also covers an empty census.
  expect(steps.map(retryEnvelopeViolation).filter(Boolean)).toEqual([]);
});

test("every step that prefetches comparison blobs bounds each attempt", () => {
  const steps = retrySteps().filter(runsPrefetch);
  expect(steps.length).toBeGreaterThan(0);
  expect(
    steps
      .filter(({ env }) => !Number.isInteger(attemptDeadline(env)))
      .map(({ where }) => where),
  ).toEqual([]);
});

test("the envelope counts an attempt deadline for every retried command", () => {
  expect(STOP_GRACE_SECONDS).toBeGreaterThan(0);
  const prefetch = `bash scripts/retry.sh bash scripts/${PREFETCH_SCRIPT}`;
  const violation = (run: string, minutes: number, env: Env) =>
    retryEnvelopeViolation({
      where: "x",
      step: { run, "timeout-minutes": minutes },
      env,
    });
  const bounded = { RETRY_ATTEMPT_TIMEOUT_SECONDS: 60 };
  expect(violation(prefetch, 5, bounded)).toBeUndefined();
  expect(violation(prefetch, 4, bounded)).toBeString();
  expect(
    violation(prefetch, 5, { RETRY_ATTEMPT_TIMEOUT_SECONDS: 120 }),
  ).toBeString();
  const twice = `bash "$NETWORK_RETRY_SCRIPT" git fetch\n"$BASH" "\${GITHUB_WORKSPACE}/scripts/retry.sh" "$BASH" x.sh`;
  expect(retryInvocations(twice)).toBe(2);
  expect(violation(twice, 5, bounded)).toBeString();
  expect(violation(twice, 10, bounded)).toBeUndefined();
  expect(retryInvocations('bash "$RUNNER_TEMP/gh-retry.sh" api x')).toBe(0);
  expect(retryInvocations('cp scripts/retry.sh "$RUNNER_TEMP/retry.sh"')).toBe(
    0,
  );
});

test("a matrix deadline is checked on every leg, and other expressions fail", () => {
  const bounded = (timeout: string): BoundedStep => ({
    where: "x",
    step: { run: "bash scripts/retry.sh bun ci", "timeout-minutes": timeout },
    env: {},
  });
  const violations = (timeout: string, legs: readonly MatrixLeg[]) =>
    deadlineLegs(bounded(timeout), legs).map(retryEnvelopeViolation);

  const githubExpression = (inner: string) => `\${{ ${inner} }}`;
  const matrixDeadline = githubExpression("matrix.install_timeout_minutes");
  expect(
    violations(matrixDeadline, [
      { install_timeout_minutes: 30 },
      { install_timeout_minutes: 5 },
    ]),
  ).toEqual([undefined, undefined]);
  expect(
    violations(matrixDeadline, [
      { install_timeout_minutes: 30 },
      { install_timeout_minutes: 1 },
    ]),
  ).toEqual([
    undefined,
    "x [matrix leg 2]: 60s deadline < 105s retry envelope",
  ]);
  expect(violations(matrixDeadline, [{ os: "macos" }])[0]).toBeString();
  expect(violations(matrixDeadline, [])[0]).toBeString();
  expect(
    violations(githubExpression("matrix.os == 'windows' && 30 || 5"), [
      { os: "windows" },
    ])[0],
  ).toBeString();
});

test("the retry envelope guard rejects a deadline that cuts off the last attempt", () => {
  const step = { run: "bash scripts/retry.sh bun ci", "timeout-minutes": 1 };
  expect(retryEnvelopeViolation({ where: "x", step, env: {} })).toBeString();
  expect(
    retryEnvelopeViolation({
      where: "x",
      step: { ...step, "timeout-minutes": 2 },
      env: { RETRY_DELAYS_SECONDS: "5 10" },
    }),
  ).toBeUndefined();
  expect(
    retryEnvelopeViolation({
      where: "x",
      step: { ...step, "timeout-minutes": 2 },
      env: { RETRY_ATTEMPTS: "6", RETRY_DELAYS_SECONDS: "5 10" },
    }),
  ).toBeString();
});
