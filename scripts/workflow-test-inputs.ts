import { Result } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import parse from "shell-quote/parse";

import {
  checkPoolJob,
  type ReadCheckPool,
  readCheckPool,
  readWorkingTreeCheckPool,
} from "./ci-check-pool-registry";
import { includesBunTestCommand } from "./flaky-test-workflow";
import {
  type Context,
  definitelyFalse,
  hasStatusCheckFunction,
  type Value,
} from "./github-expression";
import { flattenWorkflowSteps } from "./workflow-steps";

/**
 * A check that states a status function (`always()`, `!cancelled()`) also
 * runs after an earlier step failed. When that step was meant to bring the
 * check's input, the check then runs against nothing and the job reports the
 * missing input as a wall of unrelated failures (connection refused, module
 * not found) instead of its cause. Inputs are downloaded artifacts and started
 * or awaited servers. Every later step that runs repository code (`bun`,
 * including the checks a check pool step runs) consumes a downloaded artifact;
 * browser tests consume a server.
 *
 * For every input step this assumes the step failed, pins what its running
 * implies (each top-level `path == 'value'` conjunct of its condition, and of
 * the conditions of the earlier steps it required to succeed), and walks the
 * later steps: a step whose condition is then definitely false is skipped,
 * which later conditions see, and a skipped check pool step skips the checks
 * it runs. Every later consumer of that input must be skipped.
 * The failed step's outputs read as unset, so a test gated on a readiness
 * output the step writes (`steps.<id>.outputs.status == 'ready'`) passes, and
 * a step handed the input's outcome in its environment decides for itself.
 */

type Step = Record<string, unknown>;
type StepKind = {
  /** Downloads an artifact. */
  artifact: boolean;
  /** Starts or awaits a server. */
  server: boolean;
  /** Runs a Playwright suite. */
  browserTest: boolean;
  /** Runs repository code. */
  check: boolean;
};
const NEITHER: StepKind = {
  artifact: false,
  server: false,
  browserTest: false,
  check: false,
};

export type TestInputViolation = {
  /** Repository-relative workflow or composite action file. */
  file: string;
  /** Job id; undefined for a composite action. */
  job: string | undefined;
  test: string;
  input: string;
  /** What the step does with the input. */
  consumer: "browser tests" | "repository code";
};

const ARTIFACT_DOWNLOAD_SCRIPT = /\bdownload-run-artifact\.sh\b/u;
const DOWNLOAD_ARTIFACT_ACTION = "actions/download-artifact";
// `nohup ...` or a command line ending in a lone `&` starts a server.
const BACKGROUND_PROCESS = /\bnohup\b|(?:^|[^&])&[ \t]*$/mu;
const SERVER_WAIT_SCRIPT = /\bwait-for-[\w-]+\.sh\b/u;
// Playwright suites: the `test:e2e*` and `test:browser` package scripts.
const BROWSER_TEST_SCRIPT = /^test:(?:e2e|browser)(?::|$)/u;
const BUN_COMMANDS = new Set(["bun", "bunx"]);
/**
 * Artifacts that only plan work: their readers fall back when one is missing
 * (API test durations only balance shards), so no step consumes them as input.
 */
export const PLAN_ARTIFACTS: ReadonlySet<string> = new Set([
  "api-test-durations-plan",
]);
const SHELLS = new Set(["bash", "sh"]);
const YAML_EXTENSIONS = [".yml", ".yaml"] as const;
const PINNED_EQUALITY = /^([A-Za-z_][\w-]*(?:\.[\w-]+)+) == '([^']*)'$/u;
const STEP_SUCCESS = /^steps\.([\w-]+)\.(?:outcome|conclusion)$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const shellWords = (line: string): string[] => {
  const parsed = Result.try(() => parse(line, (name) => `$${name}`));
  return parsed.isOk()
    ? parsed.value.map((token) => (typeof token === "string" ? token : ""))
    : line.trim().split(/\s+/u);
};

/** A command line that runs a Playwright suite; quoted text does not count. */
const runsBrowserTests = (command: string): boolean =>
  command.split("\n").some((line) => {
    const words = shellWords(line);
    return (
      (includesBunTestCommand(line) &&
        words.some((word) => BROWSER_TEST_SCRIPT.test(word))) ||
      words.some(
        (word, index) => word === "playwright" && words[index + 1] === "test",
      )
    );
  });

/**
 * A command line that runs Bun, directly or through `bash -c '...'`; quoted
 * text that is not a shell script does not count.
 */
const runsBun = (command: string): boolean =>
  command.split("\n").some((line) => {
    const words = shellWords(line);
    return words.some(
      (word, index) =>
        BUN_COMMANDS.has(word) ||
        (word === "-c" &&
          SHELLS.has(words[index - 1] ?? "") &&
          runsBun(words[index + 1] ?? "")),
    );
  });

/**
 * Each command of a run block as its words: continued lines join, and a shell
 * operator (`&&`, `;`, `|`) ends a command.
 */
const shellCommands = (script: string): string[][] =>
  script
    .replaceAll("\\\n", " ")
    .split("\n")
    .flatMap((line) => {
      const commands: string[][] = [[]];
      for (const word of shellWords(line)) {
        if (word === "") {
          commands.push([]);
        } else {
          commands.at(-1)?.push(word);
        }
      }
      return commands.filter((words) => words.length > 0);
    });

/** A download that names only plan artifacts, each with `--name`. */
const downloadsOnlyPlans = (words: readonly string[]): boolean => {
  const names = words.flatMap((word, index) =>
    word === "--name" ? [words[index + 1] ?? ""] : [],
  );
  return (
    names.length > 0 &&
    names.every((name) => PLAN_ARTIFACTS.has(name)) &&
    !words.some((word) => word.startsWith("--pattern"))
  );
};

/** A run block downloads an input unless each of its downloads is a plan. */
const downloadsInput = (script: string): boolean =>
  shellCommands(script).some(
    (words) =>
      words.some((word) => ARTIFACT_DOWNLOAD_SCRIPT.test(word)) &&
      !downloadsOnlyPlans(words),
  );

const stepLabel = (step: Step, index: number): string => {
  const name = step["name"];
  return typeof name === "string" ? name : `steps[${String(index)}]`;
};

const conditionSource = (step: Step): string | undefined => {
  const condition = step["if"];
  if (typeof condition === "string") {
    return condition;
  }
  return typeof condition === "boolean" ? String(condition) : undefined;
};

/** GitHub prefixes a condition without a status function with `success() &&`. */
const effectiveCondition = (step: Step): string => {
  const source = conditionSource(step);
  if (source === undefined) {
    return "success()";
  }
  return hasStatusCheckFunction(source) ? source : `success() && (${source})`;
};

const isExpressionError = (error: unknown): boolean =>
  error instanceof Error &&
  "_tag" in error &&
  error._tag === "GitHubExpressionError";

/** A condition the evaluator cannot parse may run. */
const mayRun = (step: Step, context: Context): boolean => {
  try {
    return !definitelyFalse(effectiveCondition(step), context);
  } catch (error) {
    if (isExpressionError(error)) {
      return true;
    }
    throw error;
  }
};

/**
 * The `&&` operands of a condition outside parentheses and quotes, each with
 * whitespace collapsed; none when a `||` also sits at that level.
 */
const topLevelConjuncts = (condition: string): string[] => {
  const expression = condition
    .trim()
    .replace(/^\$\{\{(.*)\}\}$/su, "$1")
    .trim();
  const conjuncts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index];
    if (char === "'") {
      quoted = !quoted;
    } else if (!quoted && char === "(") {
      depth += 1;
    } else if (!quoted && char === ")") {
      depth -= 1;
    } else if (!quoted && depth === 0) {
      const pair = expression.slice(index, index + 2);
      if (pair === "||") {
        return [];
      }
      if (pair === "&&") {
        conjuncts.push(expression.slice(start, index));
        start = index + 2;
        index += 1;
      }
    }
  }
  conjuncts.push(expression.slice(start));
  return conjuncts.map((part) => part.trim().replaceAll(/\s+/gu, " "));
};

const localActionFile = (root: string, uses: string): string | undefined => {
  const directory = path.join(root, uses.slice(2));
  return YAML_EXTENSIONS.map((extension) =>
    path.join(directory, `action${extension}`),
  ).find(existsSync);
};

const actionStepsOf = (value: unknown): unknown =>
  isRecord(value) && isRecord(value["runs"]) ? value["runs"]["steps"] : [];

type Classifier = (step: Step) => StepKind;

const createClassifier = (
  root: string,
  readPool: ReadCheckPool | undefined,
): Classifier => {
  const actions = new Map<string, StepKind>();
  const classify = (step: Step): StepKind => {
    const run = step["run"];
    if (typeof run === "string") {
      return {
        artifact: downloadsInput(run),
        server: BACKGROUND_PROCESS.test(run) || SERVER_WAIT_SCRIPT.test(run),
        browserTest: runsBrowserTests(run),
        check: runsBun(run),
      };
    }
    const uses = step["uses"];
    if (typeof uses !== "string") {
      return NEITHER;
    }
    if (uses.split("@")[0]?.trim() === DOWNLOAD_ARTIFACT_ACTION) {
      return { ...NEITHER, artifact: true };
    }
    if (!uses.startsWith("./")) {
      return NEITHER;
    }
    const file = localActionFile(root, uses);
    if (file === undefined) {
      return NEITHER;
    }
    const known = actions.get(file);
    if (known !== undefined) {
      return known;
    }
    // A cycle is GitHub's error to report; classify it as neither meanwhile.
    actions.set(file, NEITHER);
    const steps = flattenWorkflowSteps(
      actionStepsOf(Bun.YAML.parse(readFileSync(file, "utf-8"))) ?? [],
      readPool,
    );
    const kind: StepKind = { ...NEITHER };
    for (const next of steps.map(classify)) {
      kind.artifact ||= next.artifact;
      kind.server ||= next.server;
      kind.browserTest ||= next.browserTest;
      kind.check ||= next.check;
    }
    actions.set(file, kind);
    return kind;
  };
  return classify;
};

/** Pins what a step's running implies, through the steps it required. */
const pinPreconditions = (
  step: Step,
  earlier: ReadonlyMap<string, Step>,
  values: Map<string, Value>,
): void => {
  const source = conditionSource(step);
  if (source === undefined) {
    return;
  }
  for (const conjunct of topLevelConjuncts(source)) {
    const match = PINNED_EQUALITY.exec(conjunct);
    const reference = match?.[1];
    const literal = match?.[2];
    if (
      reference === undefined ||
      literal === undefined ||
      values.has(reference)
    ) {
      continue;
    }
    values.set(reference, literal);
    const required = STEP_SUCCESS.exec(reference)?.[1];
    const requiredStep =
      required === undefined ? undefined : earlier.get(required);
    if (literal === "success" && requiredStep !== undefined) {
      pinPreconditions(requiredStep, earlier, values);
    }
  }
};

type FailureState = {
  values: Map<string, Value>;
  context: () => Context;
};

const failureState = (
  failed: Step,
  earlier: ReadonlyMap<string, Step>,
): FailureState => {
  const id = failed["id"];
  const continueOnError = failed["continue-on-error"];
  const values = new Map<string, Value>();
  let status: Context["status"] = {
    always: true,
    success: false,
    failure: true,
    cancelled: false,
  };
  if (continueOnError === true) {
    status = { always: true, success: true, failure: false, cancelled: false };
  } else if (continueOnError !== undefined && continueOnError !== false) {
    status = { always: true, cancelled: false };
  }
  if (typeof id === "string") {
    values.set(`steps.${id}.outcome`, "failure");
    if (continueOnError === true) {
      values.set(`steps.${id}.conclusion`, "success");
    } else if (continueOnError === undefined || continueOnError === false) {
      values.set(`steps.${id}.conclusion`, "failure");
    }
  }
  pinPreconditions(failed, earlier, values);
  const outputs = typeof id === "string" ? `steps.${id}.outputs.` : undefined;
  return {
    values,
    context: () => ({
      values: Object.fromEntries(values),
      status,
      fallback: (reference) =>
        outputs !== undefined && reference.startsWith(outputs) ? "" : undefined,
    }),
  };
};

/** For each flattened step a check pool runs, the index of its pool step. */
const poolStepIndexes = (
  steps: readonly Step[],
  readPool: ReadCheckPool,
): Map<number, number> => {
  const pooled = new Map<number, number>();
  for (const [index, step] of steps.entries()) {
    const pool = pooled.has(index) ? undefined : checkPoolJob(step);
    if (pool !== undefined) {
      const count = readCheckPool(pool, readPool).length;
      for (let offset = 1; offset <= count; offset += 1) {
        pooled.set(index + offset, index);
      }
    }
  }
  return pooled;
};

/** A step handed the input's outcome in its environment handles its failure. */
const readsOutcome = (step: Step, input: Step): boolean => {
  const id = input["id"];
  const env = step["env"];
  return (
    typeof id === "string" &&
    isRecord(env) &&
    Object.values(env).some(
      (value) =>
        typeof value === "string" &&
        new RegExp(
          String.raw`\bsteps\.${id}\.(?:outcome|conclusion)\b`,
          "u",
        ).test(value),
    )
  );
};

/** What a step does with a failed input's missing output, if anything. */
const consumes = (
  input: StepKind,
  step: StepKind,
): TestInputViolation["consumer"] | undefined => {
  if ((input.artifact || input.server) && step.browserTest) {
    return "browser tests";
  }
  return input.artifact && step.check ? "repository code" : undefined;
};

type StepsViolationsOptions = {
  steps: readonly Step[];
  file: string;
  job: string | undefined;
  classify: Classifier;
  readPool: ReadCheckPool;
};

const stepsViolations = ({
  steps,
  file,
  job,
  classify,
  readPool,
}: StepsViolationsOptions): TestInputViolation[] => {
  const kinds = steps.map(classify);
  const pooled = poolStepIndexes(steps, readPool);
  const violations: TestInputViolation[] = [];
  const reported = new Set<number>();
  const earlier = new Map<string, Step>();
  for (const [inputIndex, input] of steps.entries()) {
    const inputKind = kinds[inputIndex];
    if (inputKind !== undefined && (inputKind.artifact || inputKind.server)) {
      const state = failureState(input, earlier);
      const skippedSteps = new Set<number>();
      for (let index = inputIndex + 1; index < steps.length; index += 1) {
        const step = steps[index];
        const kind = kinds[index];
        if (step === undefined || kind === undefined) {
          continue;
        }
        // A check pool runs its checks only when its own step runs.
        const pool = pooled.get(index);
        const skipped =
          (pool !== undefined && skippedSteps.has(pool)) ||
          !mayRun(step, state.context());
        const consumer =
          skipped || readsOutcome(step, input)
            ? undefined
            : consumes(inputKind, kind);
        if (consumer !== undefined && !reported.has(index)) {
          reported.add(index);
          violations.push({
            file,
            job,
            test: stepLabel(step, index),
            input: stepLabel(input, inputIndex),
            consumer,
          });
        }
        if (skipped) {
          skippedSteps.add(index);
        }
        const id = step["id"];
        if (skipped && typeof id === "string") {
          state.values.set(`steps.${id}.outcome`, "skipped");
          state.values.set(`steps.${id}.conclusion`, "skipped");
        }
      }
    }
    const id = input["id"];
    if (typeof id === "string") {
      earlier.set(id, input);
    }
  }
  return violations;
};

type TestsWithoutInputsOptions = {
  value: unknown;
  /** Repository-relative workflow or composite action file. */
  file: string;
  /** Repository root, to read the local actions a step uses. */
  root: string;
  /** The check pools' registries; the working tree's unless a test names others. */
  readPool?: ReadCheckPool;
};

/** Steps that still consume an input after the step that brings it failed. */
export const testsWithoutInputs = ({
  value,
  file,
  root,
  readPool = readWorkingTreeCheckPool,
}: TestsWithoutInputsOptions): TestInputViolation[] => {
  if (!isRecord(value)) {
    return [];
  }
  const classify = createClassifier(root, readPool);
  const groups: { job: string | undefined; steps: unknown }[] = [];
  if (isRecord(value["jobs"])) {
    for (const [job, definition] of Object.entries(value["jobs"])) {
      if (isRecord(definition) && "steps" in definition) {
        groups.push({ job, steps: definition["steps"] });
      }
    }
  }
  if (isRecord(value["runs"]) && "steps" in value["runs"]) {
    groups.push({ job: undefined, steps: value["runs"]["steps"] });
  }
  return groups.flatMap(({ job, steps }) =>
    stepsViolations({
      steps: flattenWorkflowSteps(steps, readPool),
      file,
      job,
      classify,
      readPool,
    }),
  );
};

export const describeTestInputViolation = ({
  file,
  job,
  test,
  input,
  consumer,
}: TestInputViolation): string =>
  `${file}${job === undefined ? "" : ` job ${job}`} step "${test}" runs ${consumer} even when "${input}" failed, so a missing artifact or server shows up as unrelated failures instead of its cause; require that step's success in the consuming step's if (steps.<id>.outcome == 'success' for it, or for a later step its failure skips), or drop the consuming step's status function`;
