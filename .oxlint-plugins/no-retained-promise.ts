// Keep a promise from outliving the call that made it.
//
// A promise kept in module or closure state (a cache entry, an in-flight map,
// a memo) is awaited by later calls, which then answer with whatever another
// caller's deadline, cancellation or failure made of it. A cache keeps the
// settled value instead; a caller that misses reads under its own deadline.
//
// Flagged, wherever the type is written down:
//   const flights = new Map<string, Promise<Answer>>();
//   let warmUp: Promise<void> | undefined;            // module scope
//   type Entry = { expiresAt: number; load: Promise<Answer> };
//   class Cache { pending: Promise<Answer> | null = null; }
//
// Not flagged: a promise in a function's parameter or return type, or inside
// a function type, which lives no longer than the call.
//
// Existing holders are enforced on changed lines only until the rollout
// (scripts/guard-rollouts/no-retained-promise.json) reaches its deadline.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  isAstNode,
  isIdentifier,
} from "./utils.ts";

const RULE_NAME = "no-retained-promise";

const PROMISE_TYPES = new Set(["Promise", "PromiseLike"]);
const CONTAINERS = new Set(["Map", "WeakMap", "Set", "WeakSet"]);

// Type nodes whose promise belongs to one call rather than to stored state.
const CALL_SCOPED_TYPES = new Set([
  "TSFunctionType",
  "TSConstructorType",
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
]);

// Not searched for a promise: a call-scoped type, and an object type literal,
// whose own members the property visitor reports once each.
const UNSEARCHED_TYPES = new Set([...CALL_SCOPED_TYPES, "TSTypeLiteral"]);

const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
  "TSDeclareFunction",
]);

/**
 * Whether a promise is written in `node` outside any function type and any
 * nested object type literal.
 */
const holdsPromise = (node: unknown): boolean => {
  if (Array.isArray(node)) {
    return node.some(holdsPromise);
  }
  if (!isAstNode(node) || UNSEARCHED_TYPES.has(node.type)) {
    return false;
  }
  if (
    node.type === "TSTypeReference" &&
    isIdentifier(node.typeName) &&
    PROMISE_TYPES.has(node.typeName.name)
  ) {
    return true;
  }
  return Object.entries(node).some(
    ([key, child]) => key !== "parent" && holdsPromise(child),
  );
};

/**
 * Whether `node` sits in a function's parameters or return type, or anywhere
 * in a function type, where a promise lives no longer than the call.
 */
const inCallSignature = (node: AstNode): boolean => {
  let child: AstNode = node;
  let parent = node.parent;
  while (isAstNode(parent)) {
    if (CALL_SCOPED_TYPES.has(parent.type)) {
      return true;
    }
    if (FUNCTION_TYPES.has(parent.type)) {
      return child !== parent.body;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
};

const annotationOf = (node: AstNode): unknown =>
  isAstNode(node.typeAnnotation) ? node.typeAnnotation : null;

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          retainedPromise:
            "A promise kept beyond the call that made it is awaited by later " +
            "calls under the first caller's deadline and failure. Keep the " +
            "settled value; a caller that misses reads under its own deadline.",
        },
      },
      createOnce(context) {
        const report = (node: AstNode): void => {
          if (
            guardEnforcesLine({
              guard: RULE_NAME,
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(node.range[0]).line,
            })
          ) {
            context.report({ node, messageId: "retainedPromise" });
          }
        };
        return {
          TSPropertySignature(node) {
            if (
              isAstNode(node) &&
              !inCallSignature(node) &&
              holdsPromise(annotationOf(node))
            ) {
              report(node);
            }
          },
          PropertyDefinition(node) {
            if (isAstNode(node) && holdsPromise(annotationOf(node))) {
              report(node);
            }
          },
          NewExpression(node) {
            if (
              isAstNode(node) &&
              isIdentifier(node.callee) &&
              CONTAINERS.has(node.callee.name) &&
              holdsPromise(node.typeArguments)
            ) {
              report(node);
            }
          },
          VariableDeclarator(node) {
            if (!isAstNode(node) || !isAstNode(node.id)) {
              return;
            }
            const declaration = node.parent;
            const scope = isAstNode(declaration) ? declaration.parent : null;
            const atModuleScope =
              isAstNode(scope) &&
              (scope.type === "Program" ||
                (scope.type === "ExportNamedDeclaration" &&
                  isAstNode(scope.parent) &&
                  scope.parent.type === "Program"));
            if (atModuleScope && holdsPromise(annotationOf(node.id))) {
              report(node);
            }
          },
        };
      },
    },
  },
});
