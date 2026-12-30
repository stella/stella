import type { Context, Plugin } from "@oxlint/plugins";

import { isAstNode, memberPropertyName } from "./utils.ts";

// Catch both direct refusals and a counter checked several statements later.
const identityEvidence =
  /(?:identity[\s_-]*(?:mismatch|missing|fail|unproved|check)|missing[\s_-]*identity|consecutive[\s_-]*identity|detail[\s_-]*identity)/iu;

const guardedByIdentity = (context: Context, node: unknown) => {
  let branch = isAstNode(node) ? node.parent : null;
  while (isAstNode(branch)) {
    if (
      branch.type === "ArrowFunctionExpression" ||
      branch.type === "FunctionExpression" ||
      branch.type === "FunctionDeclaration"
    ) {
      break;
    }
    if (
      (branch.type === "IfStatement" ||
        branch.type === "ConditionalExpression" ||
        branch.type === "SwitchCase") &&
      isAstNode(branch.test) &&
      identityEvidence.test(context.sourceCode.getText(branch.test))
    ) {
      return true;
    }
    branch = branch.parent;
  }
  return false;
};

export default {
  meta: { name: "no-identity-page-abort" },
  rules: {
    "no-identity-page-abort": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          abort:
            "Return the unverified listing through crawlDecision. Only the ingestion coordinator may stop a source on identity evidence.",
        },
      },
      createOnce(context) {
        return {
          ThrowStatement(node) {
            if (
              guardedByIdentity(context, node) ||
              identityEvidence.test(context.sourceCode.getText(node))
            ) {
              context.report({ node, messageId: "abort" });
            }
          },
          CallExpression(node) {
            if (node.callee.type !== "MemberExpression") {
              return;
            }
            const method = memberPropertyName(node.callee);
            if (
              (method === "reject" || method === "err") &&
              guardedByIdentity(context, node)
            ) {
              context.report({ node, messageId: "abort" });
            }
          },
          NewExpression(node) {
            if (
              node.callee.type === "Identifier" &&
              node.callee.name === "AdapterFetchError" &&
              identityEvidence.test(context.sourceCode.getText(node))
            ) {
              context.report({ node, messageId: "abort" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
