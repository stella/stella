import {
  type Context,
  eslintCompatPlugin,
  type Variable,
} from "@oxlint/plugins";

import { createTestDeterminismRule } from "./test-determinism-rule.ts";
import { createTimeResolver } from "./test-time-resolver.ts";
import {
  type AstNode,
  isAstNode,
  isIdentifierReference,
  memberPropertyName,
  resolveImport,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-wallclock-assertions-in-tests";
const EXPECT_MODULES = new Set([
  "bun:test",
  "@playwright/test",
  "@jest/globals",
  "vitest",
]);
const COMPARISONS = new Set(["<", "<=", ">", ">=", "==", "===", "!=", "!=="]);
const ORDERED_MATCHERS = new Set([
  "toBeLessThan",
  "toBeLessThanOrEqual",
  "toBeGreaterThan",
  "toBeGreaterThanOrEqual",
  "toBeCloseTo",
  "toBeWithin",
]);

// Ordering matchers that pass only while the actual value lies after the
// expected one: a wall-clock read inside the expected argument is taken after
// the value was set, so the assertion loses the race on a slow run.
const AFTER_MATCHERS = new Set(["toBeGreaterThan", "toBeGreaterThanOrEqual"]);
const TEMPORAL_SOURCES = /^(?:@stll\/time|temporal-polyfill)(?:\/.*)?$/u;
// Temporal instants expose their epoch as properties, not methods.
const EPOCH_PROPERTIES = new Set([
  "epochMilliseconds",
  "epochNanoseconds",
  "epochSeconds",
]);

// `instant` reads the clock; `date` is a time read from data (a fixture's
// recorded date), which the clock moves away from as the calendar advances;
// `deadline` is such a date shifted by a fixed amount, which the clock passes.
type Timing = "instant" | "date" | "deadline" | "elapsed" | "ratio" | null;

type BinaryTimingOptions = { left: Timing; right: Timing; operator: unknown };
const binaryTiming = ({
  left,
  right,
  operator,
}: BinaryTimingOptions): Timing => {
  if ([left, right].includes("ratio")) {
    return "ratio";
  }
  if (operator === "/" && left !== null && right !== null) {
    return "ratio";
  }
  // Between two clock reads, or between the clock and a date: an age or a
  // time left, which grows or shrinks with the calendar.
  if (
    operator === "-" &&
    left !== null &&
    right !== null &&
    [left, right].includes("instant") &&
    [left, right].every((side) => POINTS_IN_TIME.has(side))
  ) {
    return "elapsed";
  }
  // A clock read shifted by a fixed amount is still a clock read; a stored
  // date shifted by one is a deadline. Either minus a clock read is elapsed.
  const shifted =
    right === null && (operator === "+" || operator === "-")
      ? left
      : left === null && operator === "+"
        ? right
        : null;
  if (shifted === "instant") {
    return "instant";
  }
  if (shifted === "date" || shifted === "deadline") {
    return "deadline";
  }
  if (["+", "-", "*", "/"].some((candidate) => candidate === operator)) {
    return [left, right].includes("elapsed") ? "elapsed" : null;
  }
  return null;
};

const keyName = (key: unknown): string | null => {
  const node = unwrapExpression(key);
  if (node?.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  return node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : null;
};

// The property name a node gives an elapsed time to: an object literal's
// property or a member assignment. A destructuring pattern's properties read
// values, they do not assign them, so `parentType` must be an object literal.
type AssignedNameOptions = {
  node: AstNode;
  parentType: string | null;
  timing: (node: unknown) => Timing;
};
const elapsedNameAssigned = ({
  node,
  parentType,
  timing,
}: AssignedNameOptions): string | null => {
  if (
    node.type === "Property" &&
    parentType === "ObjectExpression" &&
    node.computed !== true &&
    timing(node.value) === "elapsed"
  ) {
    return keyName(node.key);
  }
  if (node.type !== "AssignmentExpression") {
    return null;
  }
  const target = unwrapExpression(node.left);
  const name =
    target?.type === "MemberExpression" ? memberPropertyName(target) : null;
  return name !== null && timing(node.right) === "elapsed" ? name : null;
};

type CollectElapsedNamesOptions = {
  root: unknown;
  names: Set<string>;
  timing: (node: unknown) => Timing;
};
const collectElapsedNames = ({
  root,
  names,
  timing,
}: CollectElapsedNamesOptions) => {
  const pending: [unknown, string | null][] = [[root, null]];
  while (pending.length > 0) {
    const [current, parentType] = pending.pop() ?? [null, null];
    if (Array.isArray(current)) {
      for (const item of current) {
        pending.push([item, parentType]);
      }
      continue;
    }
    // Syntax nodes nest only in nodes and arrays of them.
    if (!isAstNode(current)) {
      continue;
    }
    const name = elapsedNameAssigned({ node: current, parentType, timing });
    if (name !== null) {
      names.add(name);
    }
    for (const [key, value] of Object.entries(current)) {
      if (key !== "parent" && typeof value === "object") {
        pending.push([value, current.type]);
      }
    }
  }
};

/**
 * Property names a file assigns an elapsed time to:
 * `{ elapsedMs: performance.now() - t }` returned by a helper and asserted as
 * `result.elapsedMs` elsewhere. A name counts file-wide, wherever an object
 * carries it. The detector outlives one file, so names are kept per tree.
 */
const createElapsedPropertyNames = (
  context: Context,
  timing: (node: unknown) => Timing,
) => {
  const namesByTree = new WeakMap<object, Set<string>>();
  return (): ReadonlySet<string> => {
    const root = context.sourceCode.ast;
    const known = namesByTree.get(root);
    if (known !== undefined) {
      return known;
    }
    // Lookups made while collecting see the names found so far; repeat
    // until no pass adds one, so `{ total: first.elapsedMs }` counts too.
    const names = new Set<string>();
    namesByTree.set(root, names);
    let size = -1;
    while (size !== names.size) {
      size = names.size;
      collectElapsedNames({ root, names, timing });
    }
    return names;
  };
};

const POINTS_IN_TIME = new Set<Timing>(["instant", "date", "deadline"]);

/** A clock read or a stored date keeps its kind through a conversion. */
const pointInTime = (timing: Timing): Timing =>
  POINTS_IN_TIME.has(timing) ? timing : null;

// Compared sides that race the clock: an elapsed time, or a deadline against a
// clock read, which is an age check with its bound moved across the
// comparison (`recordedAt + 90 days > Date.now()`).
const racesClock = (timings: Timing[]): boolean =>
  timings.includes("elapsed") ||
  (timings.includes("deadline") && timings.includes("instant"));

// Calls that read a time from data rather than from the clock.
const STORED_DATE_READS =
  /^(?:Date\.(?:parse|UTC)|Temporal\.(?:Instant\.(?:from|fromEpochMilliseconds|fromEpochNanoseconds)|ZonedDateTime\.from))$/u;

type CallablePaths = (
  input: unknown,
  invocation?: "call" | "construct",
) => string[];

/**
 * The values a date is read from: `new Date(value)`, `Date.parse(text)`,
 * `Date.UTC(...)` and Temporal's `Instant.from(text)` family.
 * `new Date()` reads the clock instead.
 */
const storedDateArguments = (
  callablePaths: CallablePaths,
  input: unknown,
): unknown[] | null => {
  const node = unwrapExpression(input);
  if (
    (node?.type !== "NewExpression" && node?.type !== "CallExpression") ||
    !Array.isArray(node.arguments) ||
    node.arguments.length === 0
  ) {
    return null;
  }
  const reads =
    node.type === "NewExpression"
      ? callablePaths(node.callee, "construct").includes("Date")
      : callablePaths(node.callee).some((path) => STORED_DATE_READS.test(path));
  return reads ? node.arguments : null;
};

const rule = createTestDeterminismRule({
  guard: RULE_NAME,
  message:
    "Wall-clock assertions depend on machine load. Count the work for performance assertions; use @stll/test-kit createTestClock, settledWithin, or waitFor for deterministic timing.",
  createDetector(context) {
    const { isAmbientRead, callablePaths } = createTimeResolver(context, {
      // Tests import Temporal from the shared time package or the polyfill,
      // not the global; both read the same wall clock.
      importedPaths: ({ source, imported }) =>
        imported === "Temporal" && TEMPORAL_SOURCES.test(source)
          ? ["Temporal"]
          : [],
    });
    const timing = (input: unknown, seen = new Set<Variable>()): Timing => {
      const node = unwrapExpression(input);
      if (isAmbientRead(node)) {
        return "instant";
      }
      const dateArguments = storedDateArguments(callablePaths, node);
      if (dateArguments !== null) {
        // A date built from a clock read is that clock read, and one built
        // from a deadline is that deadline.
        const built = dateArguments.map((argument) =>
          timing(argument, new Set(seen)),
        );
        if (built.includes("instant")) {
          return "instant";
        }
        return built.includes("deadline") ? "deadline" : "date";
      }
      if (isIdentifierReference(node)) {
        const variable = resolveVariable(context, node);
        if (variable === null || seen.has(variable)) {
          return null;
        }
        seen.add(variable);
        const initial = timing(stableInitializer(variable), new Set(seen));
        if (initial !== null) {
          return initial;
        }
        for (const reference of variable.references) {
          if (!reference.isWrite()) {
            continue;
          }
          const assigned = timing(reference.writeExpr, new Set(seen));
          if (assigned !== null) {
            return assigned;
          }
        }
        return null;
      }
      if (
        node?.type === "CallExpression" &&
        Array.isArray(node.arguments) &&
        node.arguments.length === 0
      ) {
        const callee = unwrapExpression(node.callee);
        if (
          callee?.type === "MemberExpression" &&
          ["getTime", "valueOf"].includes(memberPropertyName(callee) ?? "")
        ) {
          return pointInTime(timing(callee.object, new Set(seen)));
        }
      }
      if (node?.type === "MemberExpression") {
        return memberTiming(node, seen);
      }
      if (node?.type === "UnaryExpression" && node.operator === "+") {
        return timing(node.argument, new Set(seen));
      }
      if (node?.type !== "BinaryExpression") {
        return null;
      }
      const left = timing(node.left, new Set(seen));
      const right = timing(node.right, new Set(seen));
      return binaryTiming({ left, right, operator: node.operator });
    };
    const elapsedPropertyNames = createElapsedPropertyNames(context, (node) =>
      timing(node),
    );
    // A Temporal epoch property of an instant or date keeps its kind; a
    // property the file assigned an elapsed time to is elapsed.
    const memberTiming = (node: AstNode, seen: Set<Variable>): Timing => {
      const name = memberPropertyName(node) ?? "";
      const of = EPOCH_PROPERTIES.has(name)
        ? pointInTime(timing(node.object, new Set(seen)))
        : null;
      if (of !== null) {
        return of;
      }
      return elapsedPropertyNames().has(name) ? "elapsed" : null;
    };
    // An instant read in place, not one captured earlier: a captured instant
    // (or a pinned fixture clock) is the deterministic form of the same check.
    const readsClockInPlace = (input: unknown): boolean => {
      const node = unwrapExpression(input);
      if (isAmbientRead(node)) {
        return true;
      }
      if (node?.type === "MemberExpression") {
        return (
          EPOCH_PROPERTIES.has(memberPropertyName(node) ?? "") &&
          readsClockInPlace(node.object)
        );
      }
      if (
        node?.type === "CallExpression" &&
        Array.isArray(node.arguments) &&
        node.arguments.length === 0
      ) {
        const callee = unwrapExpression(node.callee);
        return (
          callee?.type === "MemberExpression" &&
          ["getTime", "valueOf"].includes(memberPropertyName(callee) ?? "") &&
          readsClockInPlace(callee.object)
        );
      }
      if (node?.type === "UnaryExpression" && node.operator === "+") {
        return readsClockInPlace(node.argument);
      }
      return (
        node?.type === "BinaryExpression" &&
        (node.operator === "+" || node.operator === "-") &&
        (readsClockInPlace(node.left) ||
          (node.operator === "+" && readsClockInPlace(node.right)))
      );
    };
    const isExpect = (input: unknown, seen = new Set<Variable>()): boolean => {
      const node = unwrapExpression(input);
      const binding = resolveImport(context, node);
      if (binding !== null) {
        return (
          EXPECT_MODULES.has(binding.moduleId) && binding.imported === "expect"
        );
      }
      if (
        node?.type === "MemberExpression" &&
        memberPropertyName(node) === "soft"
      ) {
        return isExpect(node.object, new Set(seen));
      }
      if (!isIdentifierReference(node)) {
        return false;
      }
      const variable = resolveVariable(context, node);
      if (variable === null || variable.defs.length === 0) {
        return node.name === "expect";
      }
      if (seen.has(variable)) {
        return false;
      }
      seen.add(variable);
      if (isExpect(stableInitializer(variable), new Set(seen))) {
        return true;
      }
      return variable.references.some(
        (reference) =>
          reference.isWrite() && isExpect(reference.writeExpr, new Set(seen)),
      );
    };
    return (node) => {
      if (node.type === "BinaryExpression") {
        return (
          node.operator === "/" &&
          timing(node.left) !== null &&
          timing(node.right) !== null
        );
      }
      if (node.type !== "CallExpression") {
        return false;
      }
      const callee = unwrapExpression(node.callee);
      if (isExpect(callee) && Array.isArray(node.arguments)) {
        const comparison = unwrapExpression(node.arguments.at(0));
        if (
          comparison?.type !== "BinaryExpression" ||
          typeof comparison.operator !== "string" ||
          !COMPARISONS.has(comparison.operator)
        ) {
          return false;
        }
        return racesClock([timing(comparison.left), timing(comparison.right)]);
      }
      if (
        callee?.type !== "MemberExpression" ||
        !ORDERED_MATCHERS.has(memberPropertyName(callee) ?? "")
      ) {
        return false;
      }
      const matcher = memberPropertyName(callee) ?? "";
      let negated = false;
      let subject = unwrapExpression(callee.object);
      while (subject?.type === "MemberExpression") {
        negated ||= memberPropertyName(subject) === "not";
        subject = unwrapExpression(subject.object);
      }
      if (
        subject?.type !== "CallExpression" ||
        !Array.isArray(subject.arguments) ||
        !isExpect(subject.callee)
      ) {
        return false;
      }
      const sides = [subject.arguments.at(0), ...node.arguments];
      return (
        racesClock(sides.map((side) => timing(side))) ||
        (!negated &&
          AFTER_MATCHERS.has(matcher) &&
          node.arguments.some((argument) => readsClockInPlace(argument)))
      );
    };
  },
});

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: rule.meta,
      createOnce(context) {
        return rule.createOnce(context);
      },
    },
  },
});
