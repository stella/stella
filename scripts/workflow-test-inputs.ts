import { Result } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import parse from "shell-quote/parse";

import { includesBunTestCommand } from "./flaky-test-workflow";
import {
  type Context,
  definitelyFalse,
  hasStatusCheckFunction,
  type Value,
} from "./github-expression";
import { flattenWorkflowSteps } from "./workflow-steps";

/**
 * A browser test step that states a status function (`always()`,
 * `!cancelled()`) also runs after an earlier step failed. When that step was
 * meant to bring the tests' input (a build artifact, a started or awaited
 * server), the tests then run against nothing and the job reports the missing
 * input as a wall of test failures.
 *
 * For every input step this assumes the step failed, pins what its running
 * implies (each top-level `path == 'value'` conjunct of its condition, and of
 * the conditions of the earlier steps it required to succeed), and walks the
 * later steps: a step whose condition is then definitely false is skipped,
 * which later conditions see. Every later browser test step must be skipped.
 * The failed step's outputs read as unset, so a test gated on a readiness
 * output the step writes (`steps.<id>.outputs.status == 'ready'`) passes.
 */

type Step = Record<string, unknown>;
type StepKind = { input: boolean; test: boolean };

export type TestInputViolation = {
  /** Repository-relative workflow or composite action file. */
  file: string;
  /** Job id; undefined for a composite action. */
  job: string | undefined;
  test: string;
  input: string;
};

const ARTIFACT_DOWNLOAD_SCRIPT = /\bdownload-run-artifact\.sh\b/u;
const DOWNLOAD_ARTIFACT_ACTION = "actions/download-artifact";
// `nohup ...` or a command line ending in a lone `&` starts a server.
const BACKGROUND_PROCESS = /\bnohup\b|(?:^|[^&])&[ \t]*$/mu;
const SERVER_WAIT_SCRIPT = /\bwait-for-[\w-]+\.sh\b/u;
// Playwright suites: the `test:e2e*` and `test:browser` package scripts.
const BROWSER_TEST_SCRIPT = /^test:(?:e2e|browser)(?::|$)/u;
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

const createClassifier = (root: string): Classifier => {
  const actions = new Map<string, StepKind>();
  const classify = (step: Step): StepKind => {
    const run = step["run"];
    if (typeof run === "string") {
      return {
        input:
          ARTIFACT_DOWNLOAD_SCRIPT.test(run) ||
          BACKGROUND_PROCESS.test(run) ||
          SERVER_WAIT_SCRIPT.test(run),
        test: runsBrowserTests(run),
      };
    }
    const uses = step["uses"];
    if (typeof uses !== "string") {
      return { input: false, test: false };
    }
    if (uses.split("@")[0]?.trim() === DOWNLOAD_ARTIFACT_ACTION) {
      return { input: true, test: false };
    }
    if (!uses.startsWith("./")) {
      return { input: false, test: false };
    }
    const file = localActionFile(root, uses);
    if (file === undefined) {
      return { input: false, test: false };
    }
    const known = actions.get(file);
    if (known !== undefined) {
      return known;
    }
    // A cycle is GitHub's error to report; classify it as neither meanwhile.
    actions.set(file, { input: false, test: false });
    const steps = flattenWorkflowSteps(
      actionStepsOf(Bun.YAML.parse(readFileSync(file, "utf-8"))) ?? [],
    );
    const kind: StepKind = { input: false, test: false };
    for (const next of steps.map(classify)) {
      kind.input ||= next.input;
      kind.test ||= next.test;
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

type StepsViolationsOptions = {
  steps: readonly Step[];
  file: string;
  job: string | undefined;
  classify: Classifier;
};

const stepsViolations = ({
  steps,
  file,
  job,
  classify,
}: StepsViolationsOptions): TestInputViolation[] => {
  const kinds = steps.map(classify);
  const violations: TestInputViolation[] = [];
  const reported = new Set<number>();
  const earlier = new Map<string, Step>();
  for (const [inputIndex, input] of steps.entries()) {
    if (kinds[inputIndex]?.input === true) {
      const state = failureState(input, earlier);
      for (let index = inputIndex + 1; index < steps.length; index += 1) {
        const step = steps[index];
        if (step === undefined) {
          continue;
        }
        const skipped = !mayRun(step, state.context());
        if (!skipped && kinds[index]?.test === true && !reported.has(index)) {
          reported.add(index);
          violations.push({
            file,
            job,
            test: stepLabel(step, index),
            input: stepLabel(input, inputIndex),
          });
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
};

/** Browser test steps that still run after a step that brings their input failed. */
export const testsWithoutInputs = ({
  value,
  file,
  root,
}: TestsWithoutInputsOptions): TestInputViolation[] => {
  if (!isRecord(value)) {
    return [];
  }
  const classify = createClassifier(root);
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
      steps: flattenWorkflowSteps(steps),
      file,
      job,
      classify,
    }),
  );
};

export const describeTestInputViolation = ({
  file,
  job,
  test,
  input,
}: TestInputViolation): string =>
  `${file}${job === undefined ? "" : ` job ${job}`} step "${test}" runs browser tests even when "${input}" failed, so a missing build or server shows up as test failures instead of its cause; require that step's success in the test step's if (steps.<id>.outcome == 'success' for it, or for a later step its failure skips), or drop the test step's status function`;
