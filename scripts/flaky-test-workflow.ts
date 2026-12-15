import { Result } from "better-result";
import parse from "shell-quote/parse";

import { stepConditionCovers } from "./github-expression";

type WorkflowStep = {
  run?: unknown;
  uses?: unknown;
  if?: unknown;
  id?: unknown;
};

type WorkflowJob = {
  steps?: unknown;
};

type Workflow = {
  jobs?: unknown;
};

export const QUARANTINE_ACTION =
  "./.github/actions/flaky-test-quarantine" as const;
const PRESERVED_QUARANTINE_ACTION =
  "./.quarantine-tooling/.github/actions/flaky-test-quarantine" as const;

// Operators that end one simple command and start the next: a test run
// chained after another command is still a test run.
const COMMAND_SEPARATORS: ReadonlySet<string> = new Set([
  "&&",
  "||",
  ";",
  ";;",
  ";&",
  ";;&",
  "|",
  "|&",
  "&",
  "(",
  ")",
]);

/** The words of each simple command on one shell line, in order. */
const lineCommands = (line: string): readonly (readonly string[])[] => {
  const parsed = Result.try(() => parse(line, (name) => `$${name}`));
  if (parsed.isErr()) {
    return line
      .split(/&&|\|\||[;|&()]/u)
      .map((command) => command.trim().split(/\s+/u));
  }
  const commands: string[][] = [[]];
  for (const token of parsed.value) {
    if (typeof token === "string") {
      commands.at(-1)?.push(token);
    } else if ("comment" in token) {
      break;
    } else if (token.op === "glob") {
      commands.at(-1)?.push(token.pattern);
    } else if (COMMAND_SEPARATORS.has(token.op)) {
      commands.push([]);
    } else {
      // A redirection: its target is not the command's executable.
      commands.at(-1)?.push("");
    }
  }
  return commands;
};

/** Whether the `bun` at `bunIndex` runs a test script or the test runner. */
const runsTestsFrom = (words: readonly string[], bunIndex: number) => {
  let executableIndex = bunIndex + 1;
  while (words.at(executableIndex)?.startsWith("-")) {
    const option = words.at(executableIndex);
    if (option === "--cwd" || option === "--filter") {
      executableIndex += 1;
    }
    executableIndex += 1;
  }
  if (words.at(executableIndex) === "run") {
    executableIndex += 1;
  }
  const executable = words.at(executableIndex);
  return (
    executable === "test" ||
    executable?.startsWith("test:") === true ||
    executable?.endsWith("/run-tests.ts") === true ||
    executable === "run-tests.ts"
  );
};

/**
 * Whether a `run:` script starts Bun tests anywhere: on any line, in any
 * command of a `&&`, `||`, `;` or `|` chain, and across backslash-continued
 * lines, so a test run behind a setup command is still seen.
 */
export const includesBunTestCommand = (command: string): boolean =>
  command
    .replaceAll(/\\\r?\n/gu, " ")
    .split("\n")
    .filter((line) => /\bbun\b/u.test(line))
    .some((line) =>
      lineCommands(line).some((words) =>
        words.some(
          (word, index) => word === "bun" && runsTestsFrom(words, index),
        ),
      ),
    );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const workflowSteps = (job: WorkflowJob): readonly WorkflowStep[] =>
  Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];

const conditionOf = (step: WorkflowStep): string | undefined => {
  if (step.if === undefined) {
    return "true";
  }
  return typeof step.if === "string" || typeof step.if === "boolean"
    ? String(step.if)
    : undefined;
};

export const unownedBunTestSteps = (
  value: unknown,
  workflowPath: string,
): readonly string[] => {
  if (!isRecord(value)) {
    return [];
  }
  const workflow: Workflow = value;
  if (!isRecord(workflow.jobs)) {
    return [];
  }

  const violations: string[] = [];
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (!isRecord(job)) {
      continue;
    }
    const steps = workflowSteps(job);
    let owner:
      | { condition: string | undefined; stableStepIds: ReadonlySet<string> }
      | undefined;
    const priorStepIds = new Set<string>();
    for (const [index, step] of steps.entries()) {
      if (
        step.uses === QUARANTINE_ACTION ||
        step.uses === PRESERVED_QUARANTINE_ACTION
      ) {
        owner = {
          condition: conditionOf(step),
          stableStepIds: new Set(priorStepIds),
        };
      }
      if (typeof step.id === "string") {
        priorStepIds.add(step.id.toLowerCase());
      }
      const { run } = step;
      const later = conditionOf(step);
      if (
        typeof run === "string" &&
        includesBunTestCommand(run) &&
        (owner?.condition === undefined ||
          later === undefined ||
          !stepConditionCovers({
            earlier: owner.condition,
            later,
            stableStepIds: owner.stableStepIds,
          }))
      ) {
        violations.push(`${workflowPath}: jobs.${jobName}.steps[${index}]`);
      }
    }
  }
  return violations;
};
