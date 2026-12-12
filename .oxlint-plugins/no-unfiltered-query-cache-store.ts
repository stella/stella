// Unfiltered getQueryCache().subscribe() listeners run on every TanStack Query
// cache event in the application, causing redundant snapshot reads and renders.
// Filter by query key with subscribeQueryCacheKey() or inspect event.query.

import { type Context, eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  isAstNode,
  isIdentifier,
} from "./utils.ts";

const RULE_NAME = "no-unfiltered-query-cache-store";

const isDirectMember = (node: unknown, name: string): AstNode | null => {
  if (
    !isAstNode(node) ||
    node.type !== "MemberExpression" ||
    node.computed === true ||
    node.optional === true ||
    !isIdentifier(node.property, name) ||
    !isAstNode(node.object)
  ) {
    return null;
  }
  return node.object;
};

const isQueryCacheSubscribeCall = (node: ESTree.CallExpression): boolean => {
  if (node.optional || node.arguments.length !== 1) {
    return false;
  }
  const cacheExpr = isDirectMember(node.callee, "subscribe");
  if (
    cacheExpr?.type !== "CallExpression" ||
    cacheExpr.optional === true ||
    !Array.isArray(cacheExpr.arguments) ||
    cacheExpr.arguments.length !== 0
  ) {
    return false;
  }
  return isDirectMember(cacheExpr.callee, "getQueryCache") !== null;
};

const isStoreChangeParam = (
  node: ESTree.CallExpression,
  identifierName: string,
): boolean => {
  let current: unknown = node.parent;
  while (isAstNode(current)) {
    if (
      (current.type === "ArrowFunctionExpression" ||
        current.type === "FunctionExpression") &&
      Array.isArray(current.params) &&
      current.params.length === 1 &&
      isIdentifier(current.params.at(0), identifierName)
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
};

const isUnfilteredListener = (
  call: ESTree.CallExpression,
  listener: unknown,
): boolean => {
  if (!isAstNode(listener)) {
    return false;
  }
  if (
    listener.type === "ArrowFunctionExpression" ||
    listener.type === "FunctionExpression"
  ) {
    return Array.isArray(listener.params) && listener.params.length === 0;
  }
  if (isIdentifier(listener)) {
    return isStoreChangeParam(call, listener.name);
  }
  return false;
};

const enforcesCall = (context: Context, node: ESTree.CallExpression) => {
  const file = filenameForContext(context);
  const start = context.sourceCode.getLocFromIndex(node.range[0]).line;
  const end = context.sourceCode.getLocFromIndex(node.range[1] - 1).line;

  for (let line = start; line <= end; line++) {
    if (guardEnforcesLine({ guard: RULE_NAME, file, line })) {
      return true;
    }
  }
  return false;
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          unfiltered:
            "Unfiltered getQueryCache().subscribe() runs on every query cache event in the app. Use subscribeQueryCacheKey() or filter on event.query.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            if (!isQueryCacheSubscribeCall(node)) {
              return;
            }
            const listener = node.arguments.at(0);
            if (
              !isUnfilteredListener(node, listener) ||
              !enforcesCall(context, node)
            ) {
              return;
            }
            context.report({
              node,
              messageId: "unfiltered",
            });
          },
        };
      },
    },
  },
});
