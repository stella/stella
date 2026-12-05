import { eslintCompatPlugin, type Variable } from "@oxlint/plugins";

import { createTestDeterminismRule } from "./test-determinism-rule.ts";
import { createTimeResolver } from "./test-time-resolver.ts";
import {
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

type Timing = "instant" | "elapsed" | "ratio" | null;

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
  if (operator === "-" && left === "instant" && right === "instant") {
    return "elapsed";
  }
  // An instant shifted by a fixed amount is still an instant, so subtracting
  // one from it below reads as elapsed time.
  if (
    (left === "instant" &&
      right === null &&
      (operator === "+" || operator === "-")) ||
    (left === null && right === "instant" && operator === "+")
  ) {
    return "instant";
  }
  if (["+", "-", "*", "/"].some((candidate) => candidate === operator)) {
    return [left, right].includes("elapsed") ? "elapsed" : null;
  }
  return null;
};

const rule = createTestDeterminismRule({
  guard: RULE_NAME,
  message:
    "Wall-clock assertions depend on machine load. Count the work for performance assertions; use @stll/test-kit createTestClock, settledWithin, or waitFor for deterministic timing.",
  createDetector(context) {
    const { isAmbientRead } = createTimeResolver(context, {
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
          ["getTime", "valueOf"].includes(memberPropertyName(callee) ?? "") &&
          timing(callee.object, new Set(seen)) === "instant"
        ) {
          return "instant";
        }
      }
      if (
        node?.type === "MemberExpression" &&
        EPOCH_PROPERTIES.has(memberPropertyName(node) ?? "") &&
        timing(node.object, new Set(seen)) === "instant"
      ) {
        return "instant";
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
        return (
          comparison?.type === "BinaryExpression" &&
          typeof comparison.operator === "string" &&
          COMPARISONS.has(comparison.operator) &&
          [comparison.left, comparison.right].some(
            (operand) => timing(operand) === "elapsed",
          )
        );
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
      return (
        [subject.arguments.at(0), ...node.arguments].some(
          (argument) => timing(argument) === "elapsed",
        ) ||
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
