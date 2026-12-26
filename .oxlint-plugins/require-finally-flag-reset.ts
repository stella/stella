// A flag raised around other work is lowered in a `finally`.
//
//   busy = true;
//   await save();
//   busy = false;
//
// A throw between the two leaves the flag raised, and every later call that
// tests it returns early.
//
// Flagged: `x = true` followed in the same statement list by `x = false`, with
// a call, `new`, `await`, `yield` or `throw` between them. `x` is a binding
// from outside the function, or a property (`ref.current`, `this.busy`).
// Allowed: the reset in a `finally`, also one around both writes; work between
// them that is wrapped in `Result.try`, `Result.tryPromise` or a `try` with a
// `catch`; a state setter (`setSaving(true)`), which only queues a render; a
// flag local to the function, which a throw abandons.
// Outside this check: a reset in another function or a nested block.
import type { ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  FUNCTION_NODE_TYPES,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  resolveVariable,
} from "./utils.ts";

const RULE_NAME = "require-finally-flag-reset";
const SETTER_NAME = /^set[A-Z]/u;
const CAPTURING_METHODS = new Set(["try", "tryPromise"]);
const THROWING_NODES = new Set([
  "AwaitExpression",
  "CallExpression",
  "NewExpression",
  "ThrowStatement",
  "YieldExpression",
]);

/** `Result.try(…)`, `Result.tryPromise(…)`, or a fallback read off one. */
const isCapturedCall = (node: unknown): boolean => {
  if (
    !isAstNode(node) ||
    node.type !== "CallExpression" ||
    !isAstNode(node.callee) ||
    node.callee.type !== "MemberExpression"
  ) {
    return false;
  }
  const { object } = node.callee;
  const method = memberPropertyName(node.callee) ?? "";
  return method === "unwrapOr"
    ? isCapturedCall(object)
    : isIdentifier(object) &&
        object.name === "Result" &&
        CAPTURING_METHODS.has(method);
};

const isStateSetterCall = (node: unknown): boolean =>
  isAstNode(node) &&
  node.type === "CallExpression" &&
  isIdentifier(node.callee) &&
  SETTER_NAME.test(node.callee.name);

/** Whether running `node` can throw, by the calls it makes itself. */
const canThrow = (node: unknown): boolean => {
  if (Array.isArray(node)) {
    return node.some(canThrow);
  }
  if (!isAstNode(node) || FUNCTION_NODE_TYPES.has(node.type)) {
    return false;
  }
  if (node.type === "TryStatement" && node.handler) {
    return canThrow(node.handler) || canThrow(node.finalizer);
  }
  if (node.type === "AwaitExpression" && isCapturedCall(node.argument)) {
    return canThrow(node.argument);
  }
  if (isStateSetterCall(node)) {
    return canThrow(node.arguments);
  }
  if (isCapturedCall(node)) {
    // The receiver of a fallback read is itself a captured call.
    return (
      canThrow(node.arguments) ||
      (isAstNode(node.callee) && canThrow(node.callee.object))
    );
  }
  if (THROWING_NODES.has(node.type)) {
    return true;
  }
  return Object.entries(node).some(
    ([key, child]) => key !== "parent" && canThrow(child),
  );
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          unguarded:
            "A throw before the reset leaves this flag raised. Put the work in `try` and the reset in `finally`.",
        },
        schema: [],
      },
      createOnce(context) {
        const flagWrite = (
          statement: ESTree.Node | undefined,
          value: boolean,
        ): ESTree.AssignmentExpression | null => {
          if (
            statement?.type !== "ExpressionStatement" ||
            statement.expression.type !== "AssignmentExpression"
          ) {
            return null;
          }
          const { expression } = statement;
          return expression.operator === "=" &&
            expression.right.type === "Literal" &&
            expression.right.value === value
            ? expression
            : null;
        };
        const outlivesThrow = (target: ESTree.AssignmentExpression["left"]) => {
          if (!isIdentifierReference(target)) {
            return target.type === "MemberExpression";
          }
          const binding = resolveVariable(context, target);
          return (
            binding !== null &&
            binding.scope.variableScope !==
              context.sourceCode.getScope(target).variableScope
          );
        };
        /** Whether a `finally` around `list`, in the same function, lowers it. */
        const loweredAround = (list: ESTree.Node, name: string): boolean => {
          let child: ESTree.Node = list;
          let parent = child.parent;
          while (parent && !FUNCTION_NODE_TYPES.has(parent.type)) {
            if (
              parent.type === "TryStatement" &&
              parent.finalizer &&
              parent.finalizer !== child &&
              parent.finalizer.body.some((statement) => {
                const lowered = flagWrite(statement, false);
                return (
                  lowered !== null &&
                  context.sourceCode.getText(lowered.left) === name
                );
              })
            ) {
              return true;
            }
            child = parent;
            parent = child.parent;
          }
          return false;
        };
        const inspect = (
          list: ESTree.Node,
          statements: readonly ESTree.Node[],
        ) => {
          for (const [index, statement] of statements.entries()) {
            const raised = flagWrite(statement, true);
            if (raised === null || !outlivesThrow(raised.left)) {
              continue;
            }
            const name = context.sourceCode.getText(raised.left);
            const reset = statements.findIndex((later, at) => {
              const lowered = at > index ? flagWrite(later, false) : null;
              return (
                lowered !== null &&
                context.sourceCode.getText(lowered.left) === name
              );
            });
            if (
              reset === -1 ||
              !canThrow(statements.slice(index + 1, reset)) ||
              loweredAround(list, name) ||
              !guardEnforcesLine({
                guard: RULE_NAME,
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(raised.range[0]).line,
              })
            ) {
              continue;
            }
            context.report({ node: raised, messageId: "unguarded" });
          }
        };
        return {
          BlockStatement(node) {
            inspect(node, node.body);
          },
          Program(node) {
            inspect(node, node.body);
          },
          SwitchCase(node) {
            inspect(node, node.consequent);
          },
        };
      },
    },
  },
} satisfies Plugin;
