/**
 * Oxlint JS plugin: `no-repeated-glob-construction/no-repeated-glob-construction`
 *
 * Flags `new Bun.Glob(pattern)` inside loops or per-item array iteration
 * callbacks when `pattern` is a static string literal, interpolation-free
 * template literal, or immutable `const` binding initialized with one.
 * Constructing a static `Bun.Glob` once outside the loop avoids recompiling
 * the matcher on every iteration.
 */

import { eslintCompatPlugin } from "@oxlint/plugins";
import type { Scope } from "@oxlint/plugins";

import {
  isAstNode,
  isIdentifier,
  isPerIterationLoopPosition,
  LOOP_NODE_TYPES,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const MESSAGE =
  "This static Bun.Glob is constructed on every iteration. Hoist the matcher to module or enclosing scope and reuse it.";

const ARRAY_ITERATION_METHODS = new Set([
  "map",
  "flatMap",
  "filter",
  "forEach",
  "some",
  "every",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "reduce",
  "reduceRight",
]);

const FUNCTION_NODE_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

const findVariableInScope = (scope: Scope, name: string) => {
  let current: Scope | null = scope;
  while (current !== null) {
    if (current.type === "global") {
      break;
    }
    for (const variable of current.variables) {
      if (variable.name === name && variable.defs.length > 0) {
        return variable;
      }
    }
    current = current.upper;
  }
  return null;
};

const isShadowed = (scope: Scope, name: string): boolean =>
  findVariableInScope(scope, name) !== null;

const isStaticConstPattern = (scope: Scope, node: unknown): boolean => {
  const unwrapped = unwrapExpression(node);
  if (!isAstNode(unwrapped)) {
    return false;
  }
  if (staticStringValue(unwrapped) !== null) {
    return true;
  }
  if (!isIdentifier(unwrapped)) {
    return false;
  }
  const variable = findVariableInScope(scope, unwrapped.name);
  if (variable === null || variable.defs.length !== 1) {
    return false;
  }
  const def = variable.defs.at(0);
  if (def === undefined || def.type !== "Variable") {
    return false;
  }
  const decl = def.parent;
  if (
    !isAstNode(decl) ||
    decl.type !== "VariableDeclaration" ||
    decl.kind !== "const"
  ) {
    return false;
  }
  const declarator = def.node;
  if (!isAstNode(declarator) || declarator.type !== "VariableDeclarator") {
    return false;
  }
  return staticStringValue(unwrapExpression(declarator.init)) !== null;
};

const isArrayIterationCallback = (fnNode: AstNode): boolean => {
  const parent = fnNode.parent;
  if (!isAstNode(parent) || parent.type !== "CallExpression") {
    return false;
  }
  const args = Array.isArray(parent.arguments) ? parent.arguments : [];
  if (args[0] !== fnNode) {
    return false;
  }
  const callee = unwrapExpression(parent.callee);
  if (
    !isAstNode(callee) ||
    callee.type !== "MemberExpression" ||
    callee.computed === true
  ) {
    return false;
  }
  return (
    isIdentifier(callee.property) &&
    ARRAY_ITERATION_METHODS.has(callee.property.name)
  );
};

const isInsideRepeatedExecution = (startNode: AstNode): boolean => {
  let current: AstNode = startNode;
  let parent: unknown = current.parent;
  while (isAstNode(parent)) {
    if (LOOP_NODE_TYPES.has(parent.type)) {
      if (isPerIterationLoopPosition(parent, current)) {
        return true;
      }
      // One-time position of this loop (e.g. `for-of` iterable); keep walking
      // in case an enclosing loop or iteration callback repeats it.
      current = parent;
      parent = parent.parent;
      continue;
    }
    if (FUNCTION_NODE_TYPES.has(parent.type)) {
      if (isArrayIterationCallback(parent)) {
        return true;
      }
      return false;
    }
    current = parent;
    parent = parent.parent;
  }
  return false;
};

const isBunGlobNewExpression = (scope: Scope, node: AstNode): boolean => {
  const callee = unwrapExpression(node.callee);
  if (
    !isAstNode(callee) ||
    callee.type !== "MemberExpression" ||
    callee.computed === true
  ) {
    return false;
  }
  const object = unwrapExpression(callee.object);
  if (
    !isIdentifier(object, "Bun") ||
    !isIdentifier(callee.property, "Glob") ||
    isShadowed(scope, "Bun")
  ) {
    return false;
  }
  const args = Array.isArray(node.arguments) ? node.arguments : [];
  if (args.length !== 1) {
    return false;
  }
  const patternArg = args[0];
  if (!isAstNode(patternArg) || patternArg.type === "SpreadElement") {
    return false;
  }
  return isStaticConstPattern(scope, patternArg);
};

export default eslintCompatPlugin({
  meta: { name: "no-repeated-glob-construction" },
  rules: {
    "no-repeated-glob-construction": {
      meta: {
        type: "suggestion",
        docs: {
          description:
            "Disallow constructing a static `new Bun.Glob(...)` inside loops or array iteration callbacks.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          NewExpression(node) {
            if (!isAstNode(node)) {
              return;
            }
            const scope = context.sourceCode.getScope(node);
            if (!isBunGlobNewExpression(scope, node)) {
              return;
            }
            if (!isInsideRepeatedExecution(node)) {
              return;
            }
            context.report({ node, message: MESSAGE });
          },
        };
      },
    },
  },
});
