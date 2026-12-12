// Scaling assertions that omit absolute statement or transaction ceilings.
//
// `readScalingViolations` and `writeScalingViolations` check that database work
// stays flat from N=10 to N=200, which misses a constant regression (e.g. 2 -> 4
// transactions at both cardinalities). Passing `budget: { maxStatements,
// maxTransactionRoundTrips }` (or a typed `ScalingAbsoluteBudget` variable)
// closes that gap.
import {
  type Expression,
  isObjectLiteralProperty,
  type ObjectExpression,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { parseSyntax } from "./parse-memo";

const SCALING_HELPERS = new Set([
  "readScalingViolations",
  "writeScalingViolations",
]);

const SCALING_HELPER_PATTERN = /\b(?:read|write)ScalingViolations\b/u;

const objectPropertyValue = (
  object: ObjectExpression,
  name: string,
): Expression | undefined => {
  for (const property of object.properties) {
    if (!isObjectLiteralProperty(property, object)) {
      continue;
    }
    if (staticPropertyName(property) === name) {
      return property.value;
    }
  }
  return undefined;
};

const hasExplicitCeilings = (budgetValue: Expression): boolean => {
  if (budgetValue.type === "ObjectExpression") {
    return (
      objectPropertyValue(budgetValue, "maxStatements") !== undefined &&
      objectPropertyValue(budgetValue, "maxTransactionRoundTrips") !== undefined
    );
  }
  if (budgetValue.type === "Identifier" && budgetValue.name !== "undefined") {
    return true;
  }
  return budgetValue.type === "MemberExpression";
};

export const countUnboundedScalingAssertions = (
  content: string,
  file: string,
): number => {
  if (!SCALING_HELPER_PATTERN.test(content)) {
    return 0;
  }
  const { program } = parseSyntax({ fileName: file, text: content });
  let count = 0;
  walk(program, (node) => {
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "Identifier" ||
      !SCALING_HELPERS.has(node.callee.name)
    ) {
      return;
    }
    const comparison = node.arguments.at(0);
    if (comparison?.type !== "ObjectExpression") {
      count += 1;
      return;
    }
    const budgetValue = objectPropertyValue(comparison, "budget");
    if (budgetValue === undefined || !hasExplicitCeilings(budgetValue)) {
      count += 1;
    }
  });
  return count;
};
