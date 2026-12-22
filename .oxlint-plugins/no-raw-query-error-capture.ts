import type { Plugin } from "@oxlint/plugins";

import {
  type AstNode,
  FUNCTION_NODE_TYPES,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  resolveVariable,
  type ScopeContext,
  unwrapExpression,
} from "./utils.ts";

// A failure inside a query function reaches the query's own error channel, so
// reporting it again there counts it twice and skips the owner's grading of
// transient transport failures. A same-file helper the query function calls or
// is given as its value runs inside the query too, through any number of
// same-file helpers and aliases of them. An imported helper is checked in its
// own module only when a query there reaches it.
//
// Flags:
//   queryFn: async () => { getAnalytics().captureError(error); }
//   const load = async () => { analytics.captureError(error); };
//   queryFn: () => load()
//   queryFn: load
//
// Allows:
//   queryFn: async () => { captureQueryError(error, owner); }
//   const onError = () => analytics.captureError(error); // no query reaches it

const parentOf = (node: AstNode): AstNode | null =>
  isAstNode(node.parent) ? node.parent : null;

// The identifier a function, or a name of one, is bound to: its declaration
// name or the binding that holds it, directly or, for a function written in
// place, through a wrapper call such as `useCallback(fn)`.
const functionBinding = (fn: AstNode): AstNode | null => {
  if (fn.type === "FunctionDeclaration") {
    return isIdentifier(fn.id) ? fn.id : null;
  }
  let current = fn;
  let parent = parentOf(current);
  while (
    parent !== null &&
    unwrapExpression(parent) !== parent &&
    unwrapExpression(parent) === unwrapExpression(current)
  ) {
    current = parent;
    parent = parentOf(current);
  }
  if (
    FUNCTION_NODE_TYPES.has(fn.type) &&
    parent?.type === "CallExpression" &&
    Array.isArray(parent.arguments) &&
    parent.arguments.at(0) === current
  ) {
    parent = parentOf(parent);
  }
  return parent?.type === "VariableDeclarator" && isIdentifier(parent.id)
    ? parent.id
    : null;
};

/** Whether `node` runs as part of a query function, here or through helpers. */
const runsInQueryFunction = (
  context: ScopeContext,
  node: AstNode,
  seen: Set<unknown>,
): boolean => {
  let current: AstNode | null = node;
  while (current !== null) {
    const parent = parentOf(current);
    if (
      parent?.type === "Property" &&
      parent.value === current &&
      getPropertyName(parent.key) === "queryFn"
    ) {
      return true;
    }
    if (FUNCTION_NODE_TYPES.has(current.type) || isIdentifier(current)) {
      const binding = functionBinding(current);
      const variable = isIdentifierReference(binding)
        ? resolveVariable(context, binding)
        : null;
      if (variable !== null && !seen.has(variable)) {
        seen.add(variable);
        if (
          variable.references.some(
            ({ identifier, init }) =>
              !init &&
              isAstNode(identifier) &&
              runsInQueryFunction(context, identifier, seen),
          )
        ) {
          return true;
        }
      }
    }
    current = parent;
  }
  return false;
};

export default {
  meta: { name: "no-raw-query-error-capture" },
  rules: {
    "no-raw-query-error-capture": {
      meta: {
        type: "problem",
        messages: {
          rawCapture:
            "This runs inside a query function. Report the failure with captureQueryError(error, owner) from @/lib/errors/query-result instead of captureError, or let it reach the query and report it once where the query is read.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const callee = unwrapExpression(node.callee);
            if (
              callee?.type === "MemberExpression" &&
              memberPropertyName(callee) === "captureError" &&
              isAstNode(node) &&
              runsInQueryFunction(context, node, new Set())
            ) {
              context.report({ node, messageId: "rawCapture" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
