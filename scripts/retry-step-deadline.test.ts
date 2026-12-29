import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { repositoryActionPath } from "./workflow-actions";
import { flattenWorkflowSteps } from "./workflow-steps";

// A step deadline shorter than retry.sh's own envelope silently removes the
// later attempts. Every bounded step that wraps retry.sh must fit all attempts.
const MIN_SECONDS_PER_ATTEMPT = 15;
const DEFAULT_ATTEMPTS = "3";
const DEFAULT_DELAYS = "15 45";
/** What GitHub gives a job that declares no limit. */
const DEFAULT_JOB_MINUTES = 360;

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const readRepo = (file: string) =>
  readFileSync(path.join(REPO_ROOT, file), "utf-8");

// An attempt with a deadline can last that long, plus what retry.sh gives it
// to clean up, plus a second of rounding on each of the two.
const STOP_GRACE_SECONDS = Number(
  /^STOP_GRACE_SECONDS=(\d+)$/mu.exec(readRepo("scripts/retry.sh"))?.at(1),
);
const ATTEMPT_OVERRUN_SECONDS = STOP_GRACE_SECONDS + 2;

const envSchema = v.optional(
  v.record(v.string(), v.union([v.string(), v.number(), v.boolean()])),
);
const limitSchema = v.optional(v.union([v.number(), v.string()]));
const stepSchema = v.object({
  name: v.optional(v.string()),
  run: v.optional(v.string()),
  uses: v.optional(v.string()),
  env: envSchema,
  "timeout-minutes": limitSchema,
});
type Step = v.InferOutput<typeof stepSchema>;
type Limit = v.InferOutput<typeof limitSchema>;
const matrixLegSchema = v.record(v.string(), v.unknown());
type MatrixLeg = v.InferOutput<typeof matrixLegSchema>;
const fileSchema = v.object({
  env: envSchema,
  jobs: v.optional(
    v.record(
      v.string(),
      v.object({
        env: envSchema,
        "timeout-minutes": limitSchema,
        steps: v.optional(v.array(v.unknown())),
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
  jobMinutes?: Limit;
};

// A limit may name one matrix value; each `include` leg is then checked with
// its own value. Any other expression stays unreadable, so it fails.
const MATRIX_LIMIT = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/u;
const matrixKey = (limit: Limit) =>
  typeof limit === "string" ? MATRIX_LIMIT.exec(limit)?.at(1) : undefined;
const limitOnLeg = (limit: Limit, leg: MatrixLeg): Limit => {
  const key = matrixKey(limit);
  if (key === undefined) {
    return limit;
  }
  const value = leg[key];
  return typeof value === "number" || typeof value === "string"
    ? value
    : "missing";
};
const deadlineLegs = (
  bounded: BoundedStep,
  legs: readonly MatrixLeg[],
): BoundedStep[] => {
  const { step, jobMinutes } = bounded;
  const perLeg = [step["timeout-minutes"], jobMinutes].some(
    (limit) => matrixKey(limit) !== undefined,
  );
  if (!perLeg || legs.length === 0) {
    return [bounded];
  }
  return legs.map((leg, index) => ({
    where: `${bounded.where} [matrix leg ${String(index + 1)}]`,
    env: bounded.env,
    jobMinutes: limitOnLeg(jobMinutes, leg),
    step: {
      ...step,
      "timeout-minutes": limitOnLeg(step["timeout-minutes"], leg),
    },
  }));
};

const PREFETCH_SCRIPT = "prefetch-comparison-objects.sh";
const BASH = String.raw`(?:\bbash|"\$\{?BASH\}?")\s+`;
// The helper by path, or by a variable that holds its path.
const RETRY_COMMAND = new RegExp(
  String.raw`${BASH}(?:"?[^\s"]*(?<!gh-)retry\.sh"?|"?\$\{?(?:NETWORK_RETRY_SCRIPT|CI_RETRY_SCRIPT|retry_script|retry)\}?"?)(?=\s)`,
  "gu",
);
const SCRIPT_COMMAND = new RegExp(
  String.raw`(?:${BASH}|\bsource\s+|(?:^|[;&|(]\s*))"?([^\s"]+\.sh)"?(?=[\s;)]|$)`,
  "gu",
);
const PREFETCH_COMMAND = new RegExp(
  String.raw`${BASH}"?[^\s"]*prefetch-comparison-objects\.sh`,
  "u",
);
// Assignments right before a command; a separator between them ends the run.
const INLINE_PREFIX = /(?:[A-Za-z_]\w*=(?:"[^"]*"|[^\s"';&|]*)\s+)*$/u;
const INLINE_SETTING = /(?:^|\s)(RETRY_[A-Z_]+)=("[^"]*"|\S*)(?=\s)/gu;
const EXPORTED_SETTING = /^\s*export\s+(RETRY_[A-Z_]+)=("[^"]*"|\S+)\s*$/gmu;
const REPO_SCRIPT = /(?:^|\/)((?:scripts|\.github\/actions)\/[\w./-]+\.sh)$/u;

const settings = (text: string, pattern: RegExp): Env =>
  Object.fromEntries(
    [...text.matchAll(pattern)].map(([, name = "", value = ""]) => [
      name,
      value.replaceAll('"', ""),
    ]),
  );

/** The repository script a command names; a staged copy keeps its name. */
const repoScript = (reference: string) =>
  [
    REPO_SCRIPT.exec(reference)?.at(1),
    `scripts/${path.basename(reference)}`,
  ].find(
    (file) => file !== undefined && existsSync(path.join(REPO_ROOT, file)),
  );

/** One command retry.sh repeats, with the settings that command runs under. */
type Invocation = { command: string; env: Env; source: string };

type ShellText = {
  text: string;
  env: Env;
  source: string;
  callers: readonly string[];
};

/** Retried commands in shell text and in the repository scripts it runs. */
const shellInvocations = ({
  text,
  env: inherited,
  source,
  callers,
}: ShellText): Invocation[] => {
  const exported: { indent: number; env: Env }[] = [];
  const lines = text
    .replaceAll(/\\\r?\n\s*/gu, " ")
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line));
  return lines.flatMap((line) => {
    const indent = line.search(/\S/u);
    if (indent === -1) {
      return [];
    }
    // An export covers the lines after it, until the block it is in ends.
    while ((exported.at(-1)?.indent ?? 0) > indent) {
      exported.pop();
    }
    exported.push({ indent, env: settings(line, EXPORTED_SETTING) });
    const env: Env = Object.assign(
      {},
      inherited,
      ...exported.map((scope) => scope.env),
    );
    // The settings a command at this offset runs under, its own last.
    const settingsAt = (offset: number): Env => ({
      ...env,
      ...settings(
        INLINE_PREFIX.exec(line.slice(0, offset))?.at(0) ?? "",
        INLINE_SETTING,
      ),
    });
    const retried = [...line.matchAll(RETRY_COMMAND)];
    const found: Invocation[] = retried.map((match, index) => ({
      command: line.slice(
        match.index + match[0].length,
        retried.at(index + 1)?.index,
      ),
      env: settingsAt(match.index),
      source,
    }));
    const plain = line.slice(0, retried.at(0)?.index);
    for (const match of plain.matchAll(SCRIPT_COMMAND)) {
      const { index, 1: reference = "" } = match;
      const script = repoScript(reference);
      if (script !== undefined && !callers.includes(script)) {
        found.push(
          ...shellInvocations({
            text: readRepo(script),
            env: settingsAt(index),
            source: script,
            callers: [...callers, script],
          }),
        );
      }
    }
    return found;
  });
};

const LOCAL_ACTION = /^\.\/(\.github\/actions\/[\w-]+)$/u;
const actionFile = (action: string) =>
  ["action.yml", "action.yaml"]
    .map((name) => `${action}/${name}`)
    .find((file) => existsSync(path.join(REPO_ROOT, file)));

/**
 * Retried commands of a step: its own, and those of each step of a local
 * composite action, under that inner step's settings alone.
 */
const stepInvocations = ({ step, env }: BoundedStep): Invocation[] => {
  const action = LOCAL_ACTION.exec(repositoryActionPath(step.uses ?? ""))?.at(
    1,
  );
  const file = action === undefined ? undefined : actionFile(action);
  if (file === undefined) {
    return shellInvocations({
      text: step.run ?? "",
      env,
      source: "",
      callers: [],
    });
  }
  const { runs } = v.parse(fileSchema, Bun.YAML.parse(readRepo(file)));
  return (runs?.steps ?? []).flatMap((inner) =>
    stepInvocations({
      where: file,
      step: inner,
      env: { ...env, ...inner.env },
    }),
  );
};

const retrySteps = (): BoundedStep[] => {
  const files = [
    ...readdirSync(path.join(REPO_ROOT, ".github/workflows"))
      .filter((name) => /\.ya?ml$/u.test(name))
      .map((name) => `.github/workflows/${name}`),
    ...readdirSync(path.join(REPO_ROOT, ".github/actions"), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => actionFile(`.github/actions/${entry.name}`) ?? []),
  ];
  return files.flatMap((file) => {
    const parsed = v.parse(fileSchema, Bun.YAML.parse(readRepo(file)));
    const short = file.replace(".github/", "");
    const jobs = Object.entries(parsed.jobs ?? {}).flatMap(([id, job]) => {
      const include = v.is(
        v.object({ include: v.array(matrixLegSchema) }),
        job.strategy?.matrix,
      )
        ? job.strategy.matrix.include
        : [];
      // Pooled checks count as steps, limited by their budgets.
      return v
        .parse(v.array(stepSchema), flattenWorkflowSteps(job.steps ?? []))
        .flatMap((step) =>
          deadlineLegs(
            {
              where: `${short} ${id} "${step.name ?? step.run ?? ""}"`,
              step,
              env: { ...parsed.env, ...job.env, ...step.env },
              jobMinutes: job["timeout-minutes"],
            },
            include,
          ),
        );
    });
    const actions = (parsed.runs?.steps ?? []).map((step) => ({
      where: `${short} "${step.name ?? step.run ?? ""}"`,
      step,
      env: { ...step.env },
    }));
    return [...jobs, ...actions].filter(
      (bounded) =>
        bounded.step.run?.includes("retry.sh") ||
        stepInvocations(bounded).length > 0,
    );
  });
};

const hookSchema = v.object({
  commands: v.record(
    v.string(),
    v.object({ run: v.optional(v.string()), env: envSchema }),
  ),
});

/** The Git hooks' commands. No step deadline ends them, only their own. */
const hookSteps = (): BoundedStep[] => {
  const config = v.parse(
    v.record(v.string(), v.unknown()),
    Bun.YAML.parse(readRepo("lefthook.yml")),
  );
  return Object.entries(config).flatMap(([hook, value]) =>
    v.is(hookSchema, value)
      ? Object.entries(value.commands).map(([name, { run, env }]) => ({
          where: `lefthook.yml ${hook} ${name}`,
          step: { run },
          env: { ...env },
        }))
      : [],
  );
};

const attemptDeadline = (env: Env) => {
  const value = env["RETRY_ATTEMPT_TIMEOUT_SECONDS"];
  return value === undefined ? undefined : Number(value);
};
const isAttemptDeadline = (seconds: number | undefined) =>
  Number.isSafeInteger(seconds) && Number(seconds) > 0;

/** Longest run of one retried command; without a deadline, only a floor. */
const envelopeSeconds = (env: Env) => {
  const deadline = attemptDeadline(env);
  // A floor may assume the default for a value the shell computes. A bounded
  // command may not: its unreadable setting becomes NaN and fails.
  const setting = (name: string, fallback: string) => {
    const value = String(env[name] ?? fallback);
    return deadline === undefined && value.includes("$") ? fallback : value;
  };
  const attempts = Number(setting("RETRY_ATTEMPTS", DEFAULT_ATTEMPTS));
  const delays = setting("RETRY_DELAYS_SECONDS", DEFAULT_DELAYS)
    .trim()
    .split(/\s+/u)
    .map(Number);
  let sleeps = 0;
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    sleeps += delays[Math.min(attempt, delays.length) - 1] ?? 0;
  }
  return (
    sleeps +
    attempts *
      (deadline === undefined
        ? MIN_SECONDS_PER_ATTEMPT
        : deadline + ATTEMPT_OVERRUN_SECONDS)
  );
};

const retryEnvelopeViolation = (bounded: BoundedStep) => {
  const { where, step, env, jobMinutes = DEFAULT_JOB_MINUTES } = bounded;
  const invocations = stepInvocations(bounded);
  const deadlines = invocations.map((invocation) =>
    attemptDeadline(invocation.env),
  );
  if (
    deadlines.some((value) => value !== undefined && !isAttemptDeadline(value))
  ) {
    return `${where}: RETRY_ATTEMPT_TIMEOUT_SECONDS must be a positive integer`;
  }
  // Commands with a deadline add up; of the others only a floor is known.
  const bound = invocations.filter(
    (invocation) => attemptDeadline(invocation.env) !== undefined,
  );
  const needed = bound.reduce(
    (total, invocation) => total + envelopeSeconds(invocation.env),
    bound.length === invocations.length && bound.length > 0
      ? 0
      : envelopeSeconds({
          ...env,
          ...invocations.find(
            (invocation) => attemptDeadline(invocation.env) === undefined,
          )?.env,
        }),
  );
  const stepMinutes = step["timeout-minutes"] ?? DEFAULT_JOB_MINUTES;
  const deadline = Math.min(Number(stepMinutes), Number(jobMinutes)) * 60;
  // An unreadable limit is NaN, which is never enough.
  return deadline >= needed
    ? undefined
    : `${where}: ${deadline}s deadline < ${needed}s retry envelope`;
};

const isPrefetch = ({ command }: Invocation) => PREFETCH_COMMAND.test(command);
const unboundedPrefetches = (steps: readonly BoundedStep[]) =>
  steps.flatMap((bounded) =>
    stepInvocations(bounded)
      .filter(isPrefetch)
      .filter(({ env }) => !isAttemptDeadline(attemptDeadline(env)))
      .map(({ source }) => `${bounded.where} ${source}`.trim()),
  );

test("every bounded step that wraps retry.sh fits all of its attempts", () => {
  expect(retrySteps().map(retryEnvelopeViolation).filter(Boolean)).toEqual([]);
});

test("the Rust setup retry budget is visible at each workflow call", () => {
  const calls = retrySteps().filter(({ step }) =>
    step.uses?.endsWith("/.github/actions/setup-rust"),
  );
  expect(calls.map(({ where }) => where.split(" ").at(0))).toEqual(
    expect.arrayContaining([
      "workflows/ci.yml",
      "workflows/release-desktop.yml",
    ]),
  );
  for (const call of calls) {
    const attempts = stepInvocations(call);
    expect(
      attempts.map(({ env }) => attemptDeadline(env)),
      call.where,
    ).toEqual([140]);
    expect(call.step["timeout-minutes"], call.where).toBe(8);
  }
});

test("every retried prefetch of comparison blobs bounds each attempt", () => {
  const steps = [...retrySteps(), ...hookSteps()];
  expect(unboundedPrefetches(steps)).toEqual([]);

  // A script that prefetches and that no step or hook was seen to run would pass
  // unchecked, so every such script has to be among those followed above.
  const followed = new Set(
    steps
      .flatMap(stepInvocations)
      .filter(isPrefetch)
      .map(({ source }) => source),
  );
  const prefetching = [
    ...new Bun.Glob("{scripts,.github}/**/*.sh").scanSync({
      cwd: REPO_ROOT,
      dot: true,
    }),
  ]
    .filter((file) =>
      readRepo(file)
        .split("\n")
        .some((line) => !/^\s*#/u.test(line) && PREFETCH_COMMAND.test(line)),
    )
    .toSorted();
  expect(prefetching.length).toBeGreaterThan(0);
  expect(prefetching.filter((file) => !followed.has(file))).toEqual([]);
});

const example = (
  run: string,
  minutes: number | string,
  env: Env = {},
  jobMinutes?: Limit,
): BoundedStep => ({
  where: "x",
  step: { run, "timeout-minutes": minutes },
  env,
  jobMinutes,
});
const PREFETCH = `bash scripts/retry.sh bash scripts/${PREFETCH_SCRIPT}`;
const MINUTE_ATTEMPTS = { RETRY_ATTEMPT_TIMEOUT_SECONDS: "60" };

test("the envelope counts an attempt deadline for every retried command", () => {
  expect(STOP_GRACE_SECONDS).toBeGreaterThan(0);
  const violation = (...args: Parameters<typeof example>) =>
    retryEnvelopeViolation(example(...args));
  expect(violation(PREFETCH, 5, MINUTE_ATTEMPTS)).toBeUndefined();
  expect(violation(PREFETCH, 4, MINUTE_ATTEMPTS)).toBeString();
  const twice = `bash "$NETWORK_RETRY_SCRIPT" git fetch \\\n  origin && "$BASH" "\${GITHUB_WORKSPACE}/scripts/retry.sh" "$BASH" x.sh`;
  expect(stepInvocations(example(twice, 5))).toHaveLength(2);
  expect(violation(twice, 5, MINUTE_ATTEMPTS)).toBeString();
  expect(violation(twice, 10, MINUTE_ATTEMPTS)).toBeUndefined();
  for (const other of [
    'bash "$RUNNER_TEMP/gh-retry.sh" api x',
    'cp scripts/retry.sh "$RUNNER_TEMP/retry.sh"',
    "# bash scripts/retry.sh git fetch",
  ]) {
    expect(stepInvocations(example(other, 5))).toEqual([]);
  }
});

test.each(["0", "-5", "1.5", "soon", ""])(
  "an attempt deadline of %p is rejected",
  (value) => {
    const bounded = example(PREFETCH, 60, {
      RETRY_ATTEMPT_TIMEOUT_SECONDS: value,
    });
    expect(retryEnvelopeViolation(bounded)).toBeString();
    expect(unboundedPrefetches([bounded])).toHaveLength(1);
  },
);

test("a computed delay is a floor only without an attempt deadline", () => {
  const computed =
    'RETRY_DELAYS_SECONDS="$delay 9" bash scripts/retry.sh bun ci';
  expect(retryEnvelopeViolation(example(computed, 5))).toBeUndefined();
  expect(
    retryEnvelopeViolation(example(computed, 60, MINUTE_ATTEMPTS)),
  ).toBeString();
});

test("a job limit bounds the step, and an unreadable one fails", () => {
  const expression = `\${{ inputs.minutes }}`;
  const violation = (jobMinutes: Limit) =>
    retryEnvelopeViolation(example(PREFETCH, 5, MINUTE_ATTEMPTS, jobMinutes));
  expect(violation(undefined)).toBeUndefined();
  expect(violation(5)).toBeUndefined();
  expect(violation(4)).toBeString();
  expect(violation(expression)).toBeString();
  expect(
    deadlineLegs(
      example(PREFETCH, 5, MINUTE_ATTEMPTS, `\${{ matrix.minutes }}`),
      [{ minutes: 10 }, { minutes: 4 }, {}],
    ).map((leg) => retryEnvelopeViolation(leg) === undefined),
  ).toEqual([true, false, false]);
});

test("each retried command keeps its own settings", () => {
  const run = `RETRY_ATTEMPT_TIMEOUT_SECONDS=20 ${PREFETCH}\n${PREFETCH}`;
  const deadlines = stepInvocations(example(run, 5, MINUTE_ATTEMPTS)).map(
    ({ env }) => attemptDeadline(env),
  );
  expect(deadlines).toEqual([20, 60]);
  // The action's steps each declare a deadline; the caller's is not theirs.
  const action = stepInvocations({
    where: "x",
    step: { uses: "./.github/actions/merge-target-base" },
    env: { RETRY_ATTEMPT_TIMEOUT_SECONDS: "7" },
  });
  expect(action.length).toBeGreaterThan(1);
  expect(action.map(({ env }) => attemptDeadline(env))).not.toContain(7);
});

test.each([
  {
    name: "an inline setting stays with its own command",
    run: `RETRY_ATTEMPT_TIMEOUT_SECONDS=20 ${PREFETCH} && ${PREFETCH}`,
    expected: [20, undefined],
  },
  {
    name: "a setting before a separator is not the command's",
    run: `RETRY_ATTEMPT_TIMEOUT_SECONDS=20; ${PREFETCH}`,
    expected: [undefined],
  },
  {
    name: "an export covers only the lines after it",
    run: `${PREFETCH}\nexport RETRY_ATTEMPT_TIMEOUT_SECONDS=20\n${PREFETCH}`,
    expected: [undefined, 20],
  },
  {
    name: "an export in a block ends with the block",
    run: `if x; then\n  export RETRY_ATTEMPT_TIMEOUT_SECONDS=20\n  ${PREFETCH}\nelse\n  ${PREFETCH}\nfi\n${PREFETCH}`,
    expected: [20, undefined, undefined],
  },
])("$name", ({ run, expected }) => {
  const deadlines = stepInvocations(example(run, 60)).map(({ env }) =>
    attemptDeadline(env),
  );
  expect(deadlines).toEqual([...expected]);
});

test("a script runs under the settings written before its command", () => {
  const run = "bash scripts/check-bridge-version.sh";
  const declared = stepInvocations(example(run, 5, MINUTE_ATTEMPTS));
  const inline = stepInvocations(
    example(`RETRY_ATTEMPTS=9 ${run}`, 5, MINUTE_ATTEMPTS),
  );
  expect(declared.length).toBeGreaterThan(0);
  expect(inline.map(({ env }) => env["RETRY_ATTEMPTS"])).toEqual(
    declared.map(() => "9"),
  );
  expect(declared.map(({ env }) => env["RETRY_ATTEMPTS"])).not.toContain("9");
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
