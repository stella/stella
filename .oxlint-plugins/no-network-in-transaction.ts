// Ban network and object-storage awaits inside inline database transaction
// callbacks. Holding a transaction open across remote I/O increases lock time
// and makes database completion depend on an unrelated system.

import { eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { createNetworkCallDetector } from "./network-call.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isResultTryPromiseCallback,
  unwrapExpression,
} from "./utils.ts";

const ROLLOUT_GUARD_ID = "no-network-in-transaction-safe-db";

const FIRST_ARG_SCOPED_TX_NAMES = new Set(["safeDb", "scopedDb"]);
const SECOND_ARG_SCOPED_TX_NAMES = new Set([
  "abortableTx",
  "withScopedTx",
  "withResultSavepoint",
  "resultTx",
]);

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const getType = (node: unknown): string | null =>
  isAstNode(node) ? node.type : null;

const getField = (node: unknown, field: string): unknown => {
  if (typeof node !== "object" || node === null || !(field in node)) {
    return null;
  }
  return Reflect.get(node, field);
};

type TransactionCallbackKind = "direct" | "scoped" | null;

const calleeDirectName = (callee: unknown): string | null => {
  const unwrapped = unwrapExpression(callee);
  if (isIdentifier(unwrapped)) {
    return unwrapped.name;
  }
  if (unwrapped?.type === "MemberExpression") {
    return getPropertyName(unwrapped.property);
  }
  return null;
};

const classifyTransactionCallback = (
  node: unknown,
): TransactionCallbackKind => {
  const call = getField(node, "parent");
  if (getType(call) !== "CallExpression") {
    return null;
  }
  const args = getField(call, "arguments");
  if (!Array.isArray(args)) {
    return null;
  }
  const callee = unwrapExpression(getField(call, "callee"));
  if (
    args.at(0) === node &&
    callee?.type === "MemberExpression" &&
    getPropertyName(callee.property) === "transaction"
  ) {
    return "direct";
  }
  const name = calleeDirectName(callee);
  if (name === null) {
    return null;
  }
  if (args.at(0) === node && FIRST_ARG_SCOPED_TX_NAMES.has(name)) {
    return "scoped";
  }
  if (args.at(1) === node && SECOND_ARG_SCOPED_TX_NAMES.has(name)) {
    return "scoped";
  }
  return null;
};

const transactionCallbackKind = (node: unknown): TransactionCallbackKind => {
  let current = getField(node, "parent");
  while (current !== null && current !== undefined) {
    const type = getType(current);
    if (type !== null && FUNCTION_TYPES.has(type)) {
      const kind = classifyTransactionCallback(current);
      if (kind !== null) {
        return kind;
      }
      if (!isResultTryPromiseCallback(current)) {
        return null;
      }
    }
    current = getField(current, "parent");
  }
  return null;
};

const getResultAwaitArgument = (node: unknown): unknown => {
  if (getType(node) !== "CallExpression") {
    return null;
  }
  const callee = unwrapExpression(getField(node, "callee"));
  if (
    callee?.type !== "MemberExpression" ||
    getField(callee, "computed") === true ||
    !isIdentifier(callee.object, "Result") ||
    getPropertyName(callee.property) !== "await"
  ) {
    return null;
  }
  const args = getField(node, "arguments");
  return Array.isArray(args) && args.length === 1
    ? unwrapExpression(args[0])
    : null;
};

export default eslintCompatPlugin({
  meta: { name: "no-network-in-transaction" },
  rules: {
    "no-network-in-transaction": {
      meta: {
        type: "problem",
        messages: {
          noNetworkInTransaction:
            "Do network and object-storage I/O before or after the database transaction, not inside its callback.",
        },
      },
      createOnce(context) {
        const isBaseNetworkCall = createNetworkCallDetector(context);
        const isExpandedNetworkCall = createNetworkCallDetector(context, {
          includeRemoteIoModules: true,
        });
        const reportAwaitedExpression = (
          node: ESTree.AwaitExpression | ESTree.YieldExpression,
          argument: unknown,
        ): void => {
          const isBaseCall = isBaseNetworkCall(argument);
          if (!isBaseCall && !isExpandedNetworkCall(argument)) {
            return;
          }
          const txKind = transactionCallbackKind(node);
          if (txKind === null) {
            return;
          }
          if (txKind === "direct" && isBaseCall) {
            context.report({ node, messageId: "noNetworkInTransaction" });
            return;
          }
          const filename = filenameForContext(context);
          const start = context.sourceCode.getLocFromIndex(node.range[0]).line;
          const end = context.sourceCode.getLocFromIndex(
            node.range[1] - 1,
          ).line;
          for (let line = start; line <= end; line += 1) {
            if (
              guardEnforcesLine({
                guard: ROLLOUT_GUARD_ID,
                file: filename,
                line,
              })
            ) {
              context.report({ node, messageId: "noNetworkInTransaction" });
              return;
            }
          }
        };

        return {
          AwaitExpression(node) {
            reportAwaitedExpression(node, unwrapExpression(node.argument));
          },
          YieldExpression(node) {
            if (getField(node, "delegate") !== true) {
              return;
            }
            const argument = getResultAwaitArgument(
              unwrapExpression(getField(node, "argument")),
            );
            if (argument !== null) {
              reportAwaitedExpression(node, argument);
            }
          },
        };
      },
    },
  },
});
