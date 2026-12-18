import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  type AstNode,
  type ImportedFromOptions,
  invokedCallee,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isImportedFrom,
  memberPropertyName,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

type RuleContext = ImportedFromOptions["context"];

const TOOL_UTILS_MODULE = "apps/api/src/mcp/tool-utils";
const ERROR_RESULT_NAMES: ReadonlySet<string> = new Set(["errorResult"]);
const MAX_RESOLVE_DEPTH = 4;

const isErrorValueName = (name: string): boolean =>
  name
    .replaceAll(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((part) => part === "cause" || part === "err" || part === "error");

const containsErrorValueName = (value: AstNode): boolean => {
  const node = unwrapExpression(value);
  if (node === null) {
    return false;
  }
  if (isIdentifier(node)) {
    return isErrorValueName(node.name);
  }
  if (node.type !== "MemberExpression") {
    return false;
  }
  const property = memberPropertyName(node);
  return (
    (property !== null && isErrorValueName(property)) ||
    (isAstNode(node.object) && containsErrorValueName(node.object))
  );
};

const isInternalErrorMessage = (
  context: RuleContext,
  value: unknown,
  depth = 0,
): boolean => {
  if (depth > MAX_RESOLVE_DEPTH) {
    return false;
  }
  const node = unwrapExpression(value);
  if (node === null) {
    return false;
  }
  if (
    node.type === "MemberExpression" &&
    memberPropertyName(node) === "message" &&
    isAstNode(node.object) &&
    containsErrorValueName(node.object)
  ) {
    return true;
  }
  if (node.type === "LogicalExpression") {
    if (node.operator === "&&") {
      return isInternalErrorMessage(context, node.right, depth + 1);
    }
    return (
      isInternalErrorMessage(context, node.left, depth + 1) ||
      isInternalErrorMessage(context, node.right, depth + 1)
    );
  }
  if (node.type === "ConditionalExpression") {
    return (
      isInternalErrorMessage(context, node.consequent, depth + 1) ||
      isInternalErrorMessage(context, node.alternate, depth + 1)
    );
  }
  if (node.type === "TemplateLiteral" && Array.isArray(node.expressions)) {
    return node.expressions.some((expr) =>
      isInternalErrorMessage(context, expr, depth + 1),
    );
  }
  if (isIdentifierReference(node)) {
    const variable = resolveVariable(context, node);
    const init = variable === null ? null : stableInitializer(variable);
    return init !== null && isInternalErrorMessage(context, init, depth + 1);
  }
  return false;
};

export default eslintCompatPlugin({
  meta: { name: "no-raw-mcp-error-result" },
  rules: {
    "no-raw-mcp-error-result": {
      meta: {
        type: "problem",
        messages: {
          internalMessage:
            "Do not expose an internal error message in an MCP tool result; pass the error to internalFailureResult instead.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const callNode = unwrapExpression(node);
            if (callNode === null) {
              return;
            }
            const rawCallee = unwrapExpression(callNode.callee);
            const callee = invokedCallee(callNode);
            const isErrorResultCall =
              isIdentifier(callee, "errorResult") ||
              isImportedFrom({
                context,
                node: callee,
                modules: [TOOL_UTILS_MODULE],
                names: ERROR_RESULT_NAMES,
              });
            if (!isErrorResultCall || !Array.isArray(node.arguments)) {
              return;
            }
            const callMethod =
              rawCallee?.type === "MemberExpression" && rawCallee !== callee
                ? memberPropertyName(rawCallee)
                : null;
            let messageArg: unknown = node.arguments.at(0);
            if (callMethod === "call") {
              messageArg = node.arguments.at(1);
            } else if (callMethod === "apply") {
              const argArray = unwrapExpression(node.arguments.at(1));
              messageArg =
                argArray?.type === "ArrayExpression" &&
                Array.isArray(argArray.elements)
                  ? argArray.elements.at(0)
                  : undefined;
            }
            if (!isInternalErrorMessage(context, messageArg)) {
              return;
            }
            context.report({ node, messageId: "internalMessage" });
          },
        };
      },
    },
  },
});
