// A compound assignment reads its left side before evaluating the right.
// Likewise total = total + await amount() loses concurrent additions, while
// total = (await amount()) + total reads the latest value after resuming.
// Only track bindings outside this invocation and reads in this expression.
// Separate statements, object aliases and application locks need review.
import type { ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  isIdentifierReference,
  resolveVariable,
} from "./utils.ts";

const RULE_NAME = "no-suspended-shared-write";

// In shared = ready ? shared : await load(), the read and wait are
// mutually exclusive. A read in the condition itself still matters.
const onSameBranch = (read: number, suspension: ESTree.Node) => {
  for (let node = suspension.parent; node; node = node.parent) {
    if (
      node.type === "ConditionalExpression" &&
      read >= node.consequent.range[0] &&
      read < node.consequent.range[1] &&
      suspension.range[0] >= node.alternate.range[0]
    ) {
      return false;
    }
    if (node.range[0] <= read) {
      break;
    }
  }
  return true;
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          stale:
            "This assignment reads shared state before suspending. Await the input first, then read the current value or serialize the update.",
        },
      },
      createOnce(context) {
        const reported = new WeakSet<ESTree.AssignmentExpression>();
        const inspect = (
          suspension: ESTree.AwaitExpression | ESTree.YieldExpression,
        ) => {
          for (
            let node: ESTree.Node | null = suspension.parent;
            node;
            node = node.parent
          ) {
            if (
              node.type === "FunctionDeclaration" ||
              node.type === "FunctionExpression" ||
              node.type === "ArrowFunctionExpression" ||
              node.type === "BlockStatement"
            ) {
              return;
            }
            if (
              node.type !== "AssignmentExpression" ||
              !isIdentifierReference(node.left) ||
              reported.has(node)
            ) {
              continue;
            }
            const binding = resolveVariable(context, node.left);
            const owner = context.sourceCode.getScope(node).variableScope;
            if (
              !binding ||
              binding.scope.variableScope === owner ||
              owner.type !== "function"
            ) {
              continue;
            }
            const start = node.right.range[0];
            const end = suspension.range[1];
            if (
              node.operator === "=" &&
              !binding.references.some(
                (ref) =>
                  ref.isRead() &&
                  ref.identifier.range[0] >= start &&
                  ref.identifier.range[0] < end &&
                  ref.from.variableScope === owner &&
                  onSameBranch(ref.identifier.range[0], suspension),
              )
            ) {
              continue;
            }
            reported.add(node);
            if (
              guardEnforcesLine({
                guard: RULE_NAME,
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(node.range[0]).line,
              })
            ) {
              context.report({ node, messageId: "stale" });
            }
          }
        };
        return { AwaitExpression: inspect, YieldExpression: inspect };
      },
    },
  },
} satisfies Plugin;
