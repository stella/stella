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

const EXPRESSION_PLACEHOLDER = "github-expression";

/**
 * GitHub substitutes `${{ ... }}` before the shell sees the script, so an
 * expression is one opaque word to the shell, whatever it contains. As in
 * GitHub's parser, an expression ends at the first `}}` outside a
 * single-quoted string (`''` closes and reopens one); an unclosed `${{` is
 * left as it is.
 */
const replaceGithubExpressions = (source: string): string => {
  let result = "";
  let index = 0;
  while (index < source.length) {
    const start = source.indexOf("${{", index);
    if (start === -1) {
      return result + source.slice(index);
    }
    let inString = false;
    let end = -1;
    for (let cursor = start + 3; cursor < source.length; cursor += 1) {
      if (source.charAt(cursor) === "'") {
        inString = !inString;
      } else if (!inString && source.startsWith("}}", cursor)) {
        end = cursor + 2;
        break;
      }
    }
    if (end === -1) {
      return result + source.slice(index);
    }
    result += source.slice(index, start) + EXPRESSION_PLACEHOLDER;
    index = end;
  }
  return result;
};

type ShellScript = {
  /** One line: unquoted newlines become `;`, comments and continuations go. */
  script: string;
  /** Whether a word that reads `bun` after quote removal appears outside comments. */
  hasBunWord: boolean;
};

/**
 * Rewrites a multi-line script the way bash reads it, as one line the
 * tokenizer can split into commands. A backslash before a newline continues
 * the line, except inside a comment or quotes; a comment starts at an
 * unquoted `#` that begins a word and ends at the newline. An ANSI-C `$'...'`
 * string, where a backslash escapes the next character, stays as written:
 * the tokenizer decodes it. A word whose ANSI-C string has an escape may
 * spell `bun`, so it counts as one and the tokenizer decides.
 */
const readShellScript = (source: string): ShellScript => {
  let script = "";
  let quote: "none" | "single" | "double" | "ansi" = "none";
  // The current word after quote removal, as the tokenizer will see it.
  let word = "";
  let wordStarted = false;
  let wordHasEscapedAnsi = false;
  let hasBunWord = false;
  const endWord = () => {
    hasBunWord ||= wordStarted && (word === "bun" || wordHasEscapedAnsi);
    word = "";
    wordStarted = false;
    wordHasEscapedAnsi = false;
  };
  for (let index = 0; index < source.length; index += 1) {
    const character = source.charAt(index);
    if (quote === "ansi") {
      if (character === "\\" && index + 1 < source.length) {
        script += character + source.charAt(index + 1);
        wordHasEscapedAnsi = true;
        index += 1;
      } else {
        script += character;
        if (character === "'") {
          quote = "none";
        } else {
          word += character;
        }
      }
      continue;
    }
    if (quote === "single") {
      if (character === "'") {
        quote = "none";
      } else {
        word += character;
      }
      script += character;
      continue;
    }
    if (character === "\\") {
      const rest = source.slice(index + 1);
      const newline = /^\r?\n/u.exec(rest)?.[0];
      if (newline !== undefined) {
        index += newline.length;
        continue;
      }
      script += character + rest.charAt(0);
      word += rest.charAt(0);
      wordStarted = true;
      index += 1;
      continue;
    }
    if (quote === "double") {
      if (character === '"') {
        quote = "none";
      } else {
        word += character;
      }
      script += character;
      continue;
    }
    if (character === "$" && source.charAt(index + 1) === "'") {
      quote = "ansi";
      script += "$'";
      wordStarted = true;
      index += 1;
    } else if (character === "'" || character === '"') {
      quote = character === "'" ? "single" : "double";
      script += character;
      wordStarted = true;
    } else if (character === "#" && !wordStarted) {
      const newline = source.indexOf("\n", index);
      index = (newline === -1 ? source.length : newline) - 1;
    } else if (character === "#") {
      // The tokenizer would start a comment here; bash keeps it in the word.
      script += "\\#";
      word += character;
    } else if (character === "\n") {
      endWord();
      script += ";";
    } else if (/[\s;&|()<>]/u.test(character)) {
      endWord();
      script += character;
    } else {
      script += character;
      word += character;
      wordStarted = true;
    }
  }
  endWord();
  return { script, hasBunWord };
};

/** The words of each simple command, or undefined when it cannot be read. */
const shellCommands = (
  script: string,
): readonly (readonly string[])[] | undefined => {
  const parsed = Result.try(() => parse(script, (name) => `$${name}`));
  if (parsed.isErr()) {
    return undefined;
  }
  const commands: string[][] = [[]];
  for (const token of parsed.value) {
    if (typeof token === "string") {
      commands.at(-1)?.push(token);
    } else if ("comment" in token) {
      return undefined;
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
 * lines, so a test run behind a setup command is still seen. A script the
 * tokenizer cannot read counts as a test run when a word reading `bun` after
 * quote removal is in it, so the guard fails closed without reading quoted
 * text such as `echo "bun test"` as commands.
 */
export const includesBunTestCommand = (command: string): boolean => {
  const { script, hasBunWord } = readShellScript(
    replaceGithubExpressions(command),
  );
  if (!hasBunWord) {
    return false;
  }
  const commands = shellCommands(script);
  return (
    commands === undefined ||
    commands.some((words) =>
      words.some(
        (word, index) => word === "bun" && runsTestsFrom(words, index),
      ),
    )
  );
};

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
