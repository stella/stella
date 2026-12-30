import type { Context, ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  isAstNode,
  memberPropertyName,
  repoRelativeFilename,
} from "./utils.ts";

// Catch both direct refusals and a counter checked several statements later.
const identityEvidence =
  /(?:identity[\s_-]*(?:mismatch|missing|fail|unproved|check)|missing[\s_-]*identity|consecutive[\s_-]*identity|detail[\s_-]*identity)/iu;

const guardedByIdentity = (context: Context, node: unknown) => {
  let child = node;
  let branch = isAstNode(child) ? child.parent : null;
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
        branch.type === "ConditionalExpression") &&
      branch.consequent === child &&
      isAstNode(branch.test) &&
      identityEvidence.test(context.sourceCode.getText(branch.test))
    ) {
      return true;
    }
    if (
      branch.type === "SwitchCase" &&
      isAstNode(branch.test) &&
      identityEvidence.test(context.sourceCode.getText(branch.test))
    ) {
      return true;
    }
    child = branch;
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
        const check = (node: ESTree.Node) => {
          if (
            (guardedByIdentity(context, node) ||
              identityEvidence.test(context.sourceCode.getText(node))) &&
            guardEnforcesLine({
              file: repoRelativeFilename(context),
              guard: "no-identity-page-abort",
              line: context.sourceCode.getLocFromIndex(node.range[0]).line,
            })
          ) {
            context.report({ node, messageId: "abort" });
          }
        };
        return {
          ThrowStatement: check,
          CallExpression(node) {
            if (node.callee.type !== "MemberExpression") {
              return;
            }
            if (memberPropertyName(node.callee) === "reject") {
              check(node);
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
