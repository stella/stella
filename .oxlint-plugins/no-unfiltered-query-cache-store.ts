// Unfiltered getQueryCache().subscribe() listeners run on every TanStack Query
// cache event in the application, causing redundant snapshot reads and renders.
// Filter by query key with subscribeQueryCacheKey() or inspect event.query.
//
// The cache is followed through local const aliases, and a listener named by a
// local function, or an alias of one, is read where it is declared. A listener
// that takes no event, or takes one it never reads, cannot filter. An imported
// listener is opaque.
//
// Flags:
//   queryClient.getQueryCache().subscribe(() => onStoreChange())
//   const cache = queryClient.getQueryCache(); cache.subscribe(refreshAll)
//     // where `refreshAll` is a local function without parameters
//
// Allows:
//   cache.subscribe((event) => { if (matches(event.query)) onStoreChange(); })

import type { Context, ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  resolveLocalFunction,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-unfiltered-query-cache-store";

/** Whether `value` is a query cache, spelled out or through const aliases. */
const isQueryCache = (
  context: Context,
  value: unknown,
  seen = new Set<unknown>(),
): boolean => {
  const node = unwrapExpression(value);
  if (node?.type === "CallExpression") {
    const callee = unwrapExpression(node.callee);
    return (
      callee?.type === "MemberExpression" &&
      memberPropertyName(callee) === "getQueryCache"
    );
  }
  if (!isIdentifierReference(node)) {
    return false;
  }
  const variable = resolveVariable(context, node);
  if (variable === null || seen.has(variable)) {
    return false;
  }
  seen.add(variable);
  // A destructured name holds a part of its initializer, not the cache.
  const declarator: unknown = variable.defs.at(0)?.node;
  if (!isAstNode(declarator) || !isIdentifier(declarator.id)) {
    return false;
  }
  const initializer = stableInitializer(variable);
  return initializer !== null && isQueryCache(context, initializer, seen);
};

const isQueryCacheSubscribeCall = (
  context: Context,
  node: ESTree.CallExpression,
): boolean => {
  const callee = unwrapExpression(node.callee);
  return (
    callee?.type === "MemberExpression" &&
    memberPropertyName(callee) === "subscribe" &&
    isQueryCache(context, callee.object)
  );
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

const ignoresEvent = (context: Context, listener: AstNode): boolean => {
  const event: unknown = Array.isArray(listener.params)
    ? listener.params.at(0)
    : undefined;
  if (event === undefined) {
    return true;
  }
  if (!isIdentifierReference(event)) {
    return false;
  }
  return resolveVariable(context, event)?.references.length === 0;
};

const isUnfilteredListener = (
  context: Context,
  call: ESTree.CallExpression,
  value: unknown,
): boolean => {
  const listener = unwrapExpression(value);
  if (listener === null) {
    return false;
  }
  const local = resolveLocalFunction(context, listener);
  if (local !== null) {
    return ignoresEvent(context, local);
  }
  return isIdentifier(listener) && isStoreChangeParam(call, listener.name);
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

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          unfiltered:
            "This listener runs its work on every query cache event in the app. Subscribe with subscribeQueryCacheKey({ queryClient, queryKey, onStoreChange }), or read event.query and return early for queries it does not concern.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            if (!isQueryCacheSubscribeCall(context, node)) {
              return;
            }
            const listener = node.arguments.at(0);
            if (
              !isUnfilteredListener(context, node, listener) ||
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
} satisfies Plugin;
