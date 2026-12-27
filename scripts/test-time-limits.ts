import type { JunitTestCase } from "@stll/scripts/src/junit-test-cases";
import { regExpEscape } from "@stll/text-normalize";

import {
  type CallExpression,
  type Expression,
  isFunctionLike,
  type Node,
  type ParsedSource,
  parseSource,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";

/** Bun's own limit for a test that names none. */
export const BUN_TEST_TIMEOUT_MS = 5000;

/**
 * A passing test above this share of its own limit has no room for a slower
 * runner.
 */
export const LIMIT_SHARE = 0.5;

/** How long one passed test took, and the line that registered it. */
export type TestTime = { name: string; line: number; ms: number };

/**
 * A changed test that used more than its share of the limit in every run. The
 * limit is undefined when the file does not state it in a form this reads.
 */
export type SlowTest = {
  name: string;
  ms: number;
  limitMs: number | undefined;
};

/** The times in one run's report. Undefined when a passed test has none. */
export const passedTestTimes = (
  cases: readonly JunitTestCase[],
): TestTime[] | undefined => {
  const times: TestTime[] = [];
  for (const { name, line, ms, skipped } of cases) {
    if (skipped) {
      continue;
    }
    if (line === undefined || ms === undefined) {
      return undefined;
    }
    times.push({ name, line, ms });
  }
  return times.length === 0 ? undefined : times;
};

/**
 * The numbers a file names once, at its top level. A name that anything else
 * in the file declares too may mean another value where the test stands.
 */
const numberConstants = ({ program }: ParsedSource) => {
  const declared = new Map<string, number>();
  const declare = (node: Node | null | undefined) => {
    if (node?.type === "Identifier") {
      declared.set(node.name, (declared.get(node.name) ?? 0) + 1);
    }
  };
  walk(program, (node) => {
    if (node.type === "VariableDeclarator") {
      declare(node.id);
    } else if (isFunctionLike(node) && "params" in node) {
      for (const parameter of Array.isArray(node.params) ? node.params : []) {
        declare(parameter);
      }
    }
  });
  const constants = new Map<string, Expression>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (
      declaration?.type !== "VariableDeclaration" ||
      declaration.kind !== "const"
    ) {
      continue;
    }
    for (const { id, init } of declaration.declarations) {
      if (
        id.type === "Identifier" &&
        init !== null &&
        declared.get(id.name) === 1
      ) {
        constants.set(id.name, init);
      }
    }
  }
  return constants;
};

/** Undefined when the file alone does not state the number. */
const numberOf = (
  node: Node,
  constants: ReadonlyMap<string, Expression>,
): number | undefined => {
  if (node.type === "Literal") {
    return typeof node.value === "number" ? node.value : undefined;
  }
  if (node.type === "Identifier") {
    const value = constants.get(node.name);
    if (value === undefined) {
      return undefined;
    }
    // A constant cannot be defined by itself, so each name is read once.
    const others = new Map(constants);
    others.delete(node.name);
    return numberOf(value, others);
  }
  if (node.type === "BinaryExpression") {
    const left = numberOf(node.left, constants);
    const right = numberOf(node.right, constants);
    if (left === undefined || right === undefined) {
      return undefined;
    }
    if (node.operator === "*") {
      return left * right;
    }
    return node.operator === "+" ? left + right : undefined;
  }
  return undefined;
};

/** `test`, `it` and their forms: `test.only`, `test.each(rows)`, … */
const isTestCallee = (callee: Node): boolean => {
  if (callee.type === "Identifier") {
    return callee.name === "test" || callee.name === "it";
  }
  if (callee.type === "MemberExpression") {
    return isTestCallee(callee.object);
  }
  if (callee.type === "CallExpression") {
    return isTestCallee(callee.callee);
  }
  return callee.type === "TaggedTemplateExpression" && isTestCallee(callee.tag);
};

const DEFAULT_LIMIT_SETTERS = new Set(["setDefaultTimeout", "setTimeout"]);

/** `setDefaultTimeout(…)`, or `setTimeout` as a method of `jest` or `vi`. */
const setsDefaultLimit = ({ callee }: CallExpression) => {
  if (callee.type === "Identifier") {
    return callee.name === "setDefaultTimeout";
  }
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    ["jest", "vi"].includes(callee.object.name) &&
    callee.property.type === "Identifier" &&
    DEFAULT_LIMIT_SETTERS.has(callee.property.name)
  );
};

type LimitContext = {
  constants: ReadonlyMap<string, Expression>;
  defaultMs: number | undefined;
};

const isFunctionExpression = (node: Node | undefined) =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionExpression";

const limitOf = (
  { arguments: args }: CallExpression,
  { constants, defaultMs }: LimitContext,
): number | undefined => {
  if (args.some(({ type }) => type === "SpreadElement")) {
    return undefined;
  }
  // The options stand after the body, or before a body written in place.
  const [, second, third] = args;
  const options =
    second?.type === "ObjectExpression" || isFunctionExpression(third)
      ? second
      : third;
  if (options === undefined) {
    return defaultMs;
  }
  if (options.type !== "ObjectExpression") {
    return numberOf(options, constants);
  }
  for (const property of options.properties) {
    // A spread may set the limit.
    if (property.type !== "Property") {
      return undefined;
    }
    if (staticPropertyName(property) === "timeout") {
      return numberOf(property.value, constants);
    }
  }
  return defaultMs;
};

type DeclaredTest = {
  start: number;
  end: number;
  firstLine: number;
  lastLine: number;
  /** The title, when the file writes the name the runner reports. */
  title: string | undefined;
  /** Matches the names a table or template title stands for. */
  titles: RegExp | undefined;
  limitMs: number | undefined;
  /** What the test does: its text without title, table, comments or layout. */
  body: string;
};

/** The text of a span without comments, layout or trailing commas. */
const plainText = (
  { sourceText, comments }: ParsedSource,
  { start, end }: { start: number; end: number },
) => {
  let text = "";
  let from = start;
  for (const comment of comments) {
    if (comment.start >= from && comment.end <= end) {
      text += sourceText.slice(from, comment.start);
      from = comment.end;
    }
  }
  return `${text}${sourceText.slice(from, end)}`
    .replaceAll(/\s+/gu, "")
    .replaceAll(/,(?=[)\]}])/gu, "");
};

const literalTitle = (title: Node | undefined) =>
  title?.type === "Literal" &&
  typeof title.value === "string" &&
  !/[$%]/u.test(title.value)
    ? title.value
    : undefined;

/** A placeholder of `test.each`: `%s`, `%#`, `$name`, `$a.b`, … */
const TITLE_PLACEHOLDER = /%[#%a-zA-Z]|\$[\w.#]+/gu;

/** Undefined when the title has no text of its own to know the test by. */
const titlePattern = (title: Node | undefined): RegExp | undefined => {
  let parts: string[];
  if (title?.type === "Literal" && typeof title.value === "string") {
    parts = [title.value];
  } else if (title?.type === "TemplateLiteral") {
    parts = title.quasis.map(({ value }) => value.cooked ?? value.raw);
  } else {
    return undefined;
  }
  const texts = parts.flatMap((part) => part.split(TITLE_PLACEHOLDER));
  return texts.some((text) => /\w{3}/u.test(text))
    ? new RegExp(
        `^${texts.map((text) => regExpEscape(text)).join("[^]*")}$`,
        "u",
      )
    : undefined;
};

const declaredTests = (
  file: string,
  source: string,
  runnerMs: number,
): DeclaredTest[] => {
  const parsed = parseSource(file, source);
  const constants = numberConstants(parsed);
  const calls: CallExpression[] = [];
  const setters: CallExpression[] = [];
  walk(parsed.program, (node) => {
    if (node.type !== "CallExpression") {
      return;
    }
    if (setsDefaultLimit(node)) {
      setters.push(node);
    } else if (isTestCallee(node.callee) && node.arguments.length > 1) {
      calls.push(node);
    }
  });
  const [setter] = setters;
  const [limit] = setter?.arguments ?? [];
  let defaultMs: number | undefined;
  if (setter === undefined) {
    defaultMs = runnerMs;
  } else if (
    // One call for the whole file, before its tests: anything else may leave
    // each test another default.
    setters.length === 1 &&
    limit !== undefined &&
    parsed.program.body.some(
      (statement) =>
        statement.type === "ExpressionStatement" &&
        statement.expression === setter,
    ) &&
    calls.every((call) => call.start > setter.start)
  ) {
    defaultMs = numberOf(limit, constants);
  }
  return calls.map((call) => {
    const [title, second] = call.arguments;
    // A body written elsewhere says nothing here, so the title tells tests
    // with the same body apart.
    const inPlace = call.arguments.some((argument) =>
      isFunctionExpression(argument),
    );
    const from = inPlace ? (second?.start ?? call.start) : (title?.start ?? 0);
    return {
      start: call.start,
      end: call.end,
      firstLine: parsed.locate(call.start).line,
      lastLine: parsed.locate(call.end).line,
      title: literalTitle(title),
      titles: titlePattern(title),
      limitMs: limitOf(call, { constants, defaultMs }),
      body: plainText(parsed, { start: from, end: call.end }),
    };
  });
};

/** The innermost test call around the line that registered a test. */
const registeredBy = (
  tests: readonly DeclaredTest[],
  { name, line }: Pick<TestTime, "name" | "line">,
) => {
  const [innermost] = tests
    .filter(({ firstLine, lastLine }) => firstLine <= line && line <= lastLine)
    .toSorted((a, b) => a.end - a.start - (b.end - b.start));
  return innermost?.title === undefined || innermost.title === name
    ? innermost
    : undefined;
};

type LimitByNameOptions = {
  file: string;
  source: string;
  /** The test's own name, without its describe path. */
  name: string;
  /** The limit the runner sets for a test that names none. */
  runnerMs: number;
};

/**
 * The limit of the test a file declares under a name: what a log has to go by,
 * as it holds no line. Undefined when no declaration, or declarations with more
 * than one limit, answer to the name.
 */
export const limitByName = ({
  file,
  source,
  name,
  runnerMs,
}: LimitByNameOptions): number | undefined => {
  const tests = declaredTests(file, source, runnerMs);
  const exact = tests.filter(({ title }) => title === name);
  const named =
    exact.length > 0
      ? exact
      : tests.filter(({ titles }) => titles?.test(name) === true);
  const limits = new Set(named.map(({ limitMs }) => limitMs));
  const [limit] = limits;
  return limits.size === 1 ? limit : undefined;
};

/** A run may hold a test twice; its faster time counts. */
const fastest = (run: readonly TestTime[]) => {
  const times = new Map<string, TestTime>();
  for (const time of run) {
    const key = `${time.line}:${time.name}`;
    const known = times.get(key);
    if (known === undefined || time.ms < known.ms) {
      times.set(key, time);
    }
  }
  return times;
};

export type ChangedTestTimes = {
  file: string;
  source: string;
  /** The file before the change; undefined when the change adds it. */
  base: string | undefined;
  /** The limit the runner sets for a test that names none. */
  runnerMs: number;
  /** The passed tests of each run, one entry per process. */
  runs: readonly (readonly TestTime[])[];
};

/**
 * The tests this change adds or edits that used more than their share of the
 * limit in every run. One run proves nothing about a shared machine. A test
 * that is only renamed, moved or laid out anew is unchanged, and so is one
 * whose table of cases alone changed.
 */
export const slowChangedTests = ({
  file,
  source,
  base,
  runnerMs,
  runs,
}: ChangedTestTimes): SlowTest[] => {
  const [first, ...others] = runs.map(fastest);
  if (first === undefined || others.length === 0) {
    return [];
  }
  const tests = declaredTests(file, source, runnerMs);
  const unchanged = new Set(
    base === undefined
      ? []
      : declaredTests(file, base, runnerMs).map(({ body }) => body),
  );
  return [...first].flatMap(([key, time]) => {
    const declared = registeredBy(tests, time);
    if (declared === undefined || unchanged.has(declared.body)) {
      return [];
    }
    const { limitMs } = declared;
    let ms = time.ms;
    for (const run of others) {
      ms = Math.min(ms, run.get(key)?.ms ?? 0);
    }
    return ms > (limitMs ?? runnerMs) * LIMIT_SHARE
      ? [{ name: time.name, ms: Math.round(ms), limitMs }]
      : [];
  });
};
