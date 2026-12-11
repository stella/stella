/**
 * The single in-memory evaluator for the condition AST. Domain
 * code supplies a `resolve` adapter that turns a non-literal
 * operand into a concrete value; everything else (operators,
 * boolean combination, negation) lives here so semantics never
 * drift between view filters, extraction gating, and templates.
 */
import { panic } from "better-result";

import type {
  CompareNode,
  CompareOp,
  ConditionNode,
  Operand,
  PredicateNode,
  RefOperand,
} from "./schema";

export type ConditionValue =
  string | number | boolean | string[] | null | undefined;

export type OperandResolver = (operand: RefOperand) => ConditionValue;

const assertNever = (value: never): never =>
  panic(`Unsupported condition variant: ${String(value)}`);

export const evaluateCondition = (
  node: ConditionNode,
  resolve: OperandResolver,
): boolean => {
  switch (node.type) {
    case "group": {
      const evalChild = (child: ConditionNode) =>
        evaluateCondition(child, resolve);
      // Empty AND ⇒ true (matches all); empty OR ⇒ false.
      const combined =
        node.combinator === "and"
          ? node.children.every(evalChild)
          : node.children.some(evalChild);
      return node.negated ? !combined : combined;
    }
    case "compare":
      return evaluateCompare(node, resolve);
    case "predicate":
      return evaluatePredicate(node, resolve);
    default:
      return assertNever(node);
  }
};

const resolveOperand = (
  operand: Operand,
  resolve: OperandResolver,
): ConditionValue => {
  if (operand.type === "literal") {
    return operand.value;
  }
  return resolve(operand);
};

// ── Comparisons ───────────────────────────────────────────

const evaluateCompare = (
  node: CompareNode,
  resolve: OperandResolver,
): boolean => {
  const left = resolveOperand(node.left, resolve);
  const right = resolveOperand(node.right, resolve);
  return compareValues(left, node.op, right);
};

/** Normalize for equality: nullish ⇒ "", arrays ⇒ comma-joined. */
const normScalar = (value: ConditionValue): string => {
  if (value === null || value === undefined) {
    return "";
  }
  if (Array.isArray(value)) {
    return value.join(",");
  }
  return String(value);
};

const toNumber = (value: ConditionValue): number | undefined => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

const compareValues = (
  left: ConditionValue,
  op: CompareOp,
  right: ConditionValue,
): boolean => {
  if (op === "eq") {
    return normScalar(left) === normScalar(right);
  }
  if (op === "neq") {
    return normScalar(left) !== normScalar(right);
  }

  // Numeric comparison when the right-hand value (the literal, in Table
  // filters) is a number: a non-numeric left value is then excluded. When the
  // right value is non-numeric — e.g. an ISO date string — compare
  // lexicographically so dates order chronologically, matching the SQL side.
  const rn = toNumber(right);
  if (rn !== undefined) {
    const ln = toNumber(left);
    if (ln === undefined) {
      return false;
    }
    switch (op) {
      case "gt":
        return ln > rn;
      case "lt":
        return ln < rn;
      case "gte":
        return ln >= rn;
      case "lte":
        return ln <= rn;
      default:
        return assertNever(op);
    }
  }

  const ls = normScalar(left);
  const rs = normScalar(right);
  // A blank/absent value is not comparable: exclude it from ordered
  // comparisons (so "date is before X" never matches rows with no date),
  // mirroring the numeric branch's exclusion of non-numeric values.
  if (ls === "") {
    return false;
  }
  switch (op) {
    case "gt":
      return ls > rs;
    case "lt":
      return ls < rs;
    case "gte":
      return ls >= rs;
    case "lte":
      return ls <= rs;
    default:
      return assertNever(op);
  }
};

// ── Predicates ────────────────────────────────────────────

const isTruthy = (value: ConditionValue): boolean => {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  return value.length > 0;
};

const asArray = (value: ConditionValue): string[] => {
  if (Array.isArray(value)) {
    return value;
  }
  if (value === null || value === undefined || value === "") {
    return [];
  }
  return [String(value)];
};

const evaluatePredicate = (
  node: PredicateNode,
  resolve: OperandResolver,
): boolean => {
  const actual = resolveOperand(node.operand, resolve);

  switch (node.op) {
    case "is_empty":
      return asArray(actual).length === 0;
    case "is_not_empty":
      return asArray(actual).length > 0;
    case "is_truthy":
      return isTruthy(actual);
    case "contains":
      return matchesContains(actual, node.value);
    case "not_contains":
      return !matchesContains(actual, node.value);
    case "starts_with":
      return normScalar(actual)
        .toLowerCase()
        .startsWith(String(node.value ?? "").toLowerCase());
    case "ends_with":
      return normScalar(actual)
        .toLowerCase()
        .endsWith(String(node.value ?? "").toLowerCase());
    case "contains_all": {
      const present = asArray(actual);
      return asArray(node.value).every((want) => present.includes(want));
    }
    case "in":
      return asArray(node.value).includes(normScalar(actual));
    default:
      return assertNever(node.op);
  }
};

/** Substring match on a scalar, or membership on an array. */
const matchesContains = (
  actual: ConditionValue,
  value: string | string[] | undefined,
): boolean => {
  const needle = String(value ?? "").toLowerCase();
  if (Array.isArray(actual)) {
    return actual.some((item) => item.toLowerCase() === needle);
  }
  return normScalar(actual).toLowerCase().includes(needle);
};

/**
 * Whether a leaf is an incomplete filter — a comparison or value-bearing
 * predicate whose value has not been entered yet. `is_empty`/`is_not_empty`/
 * `is_truthy` carry no value by design and are complete.
 *
 * A comparison against `""` is incomplete, `eq`/`neq` included: it is the row a
 * picker seeds, and blankness is expressed by `is_empty`.
 */
const isIncompleteLeaf = (node: CompareNode | PredicateNode): boolean => {
  if (node.type === "compare") {
    return node.right.type === "literal" && String(node.right.value) === "";
  }
  const { op, value } = node;
  switch (op) {
    case "is_empty":
    case "is_not_empty":
    case "is_truthy":
      return false;
    case "contains":
    case "not_contains":
    case "starts_with":
    case "ends_with":
      return value === undefined || String(value) === "";
    case "contains_all":
    case "in":
      return asArray(value).length === 0;
    default:
      return assertNever(op);
  }
};

/**
 * Drops incomplete leaves and any group left empty, recursing into groups, so
 * an in-progress filter contributes no constraint. The SQL compiler prunes the
 * same way (a `null` op-condition is dropped from `and()`/`or()`); applying
 * this before in-memory evaluation keeps the two implementations in agreement —
 * crucially under `or`, where a leaf evaluated as vacuously-true would not match
 * a dropped one. Returns `null` when the whole node is incomplete.
 */
export const pruneIncomplete = (node: ConditionNode): ConditionNode | null => {
  if (node.type === "group") {
    const children = node.children
      .map(pruneIncomplete)
      .filter((child): child is ConditionNode => child !== null);
    if (children.length === 0) {
      return null;
    }
    return { ...node, children };
  }
  return isIncompleteLeaf(node) ? null : node;
};
