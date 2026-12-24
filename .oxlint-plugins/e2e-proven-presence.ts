/**
 * Browser specs that assert nothing.
 *
 * `no-absence-before-render`: a navigation with `waitUntil: "commit"` returns
 * before the page has drawn anything, so an absence check that follows it
 * passes on the empty document. Something must be seen first. Locators,
 * constants and API calls between the two draw nothing and are looked past;
 * any other step ends the search, so a wait inside a helper is not judged.
 *
 * `no-assertion-behind-visibility`: `isVisible()` answers at once, so an
 * assertion inside `if (await locator.isVisible())` is skipped whenever the
 * element is late or gone. Choosing the next click that way stays allowed; the
 * assertion belongs after the branch.
 */
import type { Context, Plugin, Ranged } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  everyNode,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

const NAVIGATIONS: ReadonlySet<string> = new Set([
  "goBack",
  "goForward",
  "goto",
  "reload",
]);
const PRESENCE: ReadonlySet<string> = new Set([
  "toBeAttached",
  "toBeInViewport",
  "toBeVisible",
  "toContainText",
  "toHaveText",
]);
const API_HELPER = /^api[A-Z]/u;

const calledMember = (call: AstNode) => {
  const callee = unwrapExpression(call.callee);
  return callee?.type === "MemberExpression" ? callee : null;
};

const callArguments = (call: AstNode): readonly unknown[] =>
  Array.isArray(call.arguments) ? call.arguments : [];

/** The call a statement awaits, or null for any other statement. */
const awaitedCall = (statement: AstNode): AstNode | null => {
  const expression =
    statement.type === "ExpressionStatement"
      ? unwrapExpression(statement.expression)
      : null;
  const call =
    expression?.type === "AwaitExpression"
      ? unwrapExpression(expression.argument)
      : null;
  return call?.type === "CallExpression" ? call : null;
};

const isCommitNavigation = (statement: AstNode) => {
  const call = awaitedCall(statement);
  const member = call && calledMember(call);
  if (!call || !member) {
    return false;
  }
  return (
    NAVIGATIONS.has(getPropertyName(member.property) ?? "") &&
    callArguments(call).some((argument) =>
      everyNode(argument).some(
        (node) =>
          node.type === "Property" &&
          getPropertyName(node.key) === "waitUntil" &&
          staticStringValue(node.value) === "commit",
      ),
    )
  );
};

/** `expect(…).toBeHidden()`, `.toHaveCount(0)` or a negated presence check. */
const isAbsenceCheck = (call: AstNode) => {
  const matcher = calledMember(call);
  const name = matcher && getPropertyName(matcher.property);
  if (!matcher || !name) {
    return false;
  }
  const receiver = unwrapExpression(matcher.object);
  const negated =
    receiver?.type === "MemberExpression" &&
    getPropertyName(receiver.property) === "not";
  const subject = negated ? unwrapExpression(receiver.object) : receiver;
  if (
    subject?.type !== "CallExpression" ||
    !isIdentifier(subject.callee, "expect")
  ) {
    return false;
  }
  if (negated) {
    return PRESENCE.has(name);
  }
  if (name === "toBeHidden") {
    return true;
  }
  const count = unwrapExpression(callArguments(call).at(0));
  return (
    name === "toHaveCount" && count?.type === "Literal" && count.value === 0
  );
};

/** A step after which the page is as empty as before. */
const drawsNothing = (statement: AstNode) => {
  const awaited = everyNode(statement).filter(
    (node) => node.type === "AwaitExpression",
  );
  return awaited.every((node) => {
    const call = unwrapExpression(node.argument);
    const callee =
      call?.type === "CallExpression" ? unwrapExpression(call.callee) : null;
    return (
      callee?.type === "Identifier" &&
      typeof callee.name === "string" &&
      API_HELPER.test(callee.name)
    );
  });
};

const isVisibilityQuestion = (node: AstNode) => {
  if (node.type !== "CallExpression") {
    return false;
  }
  const member = calledMember(node);
  return member !== null && getPropertyName(member.property) === "isVisible";
};

const assertionsIn = (branch: unknown) =>
  everyNode(branch).filter(
    (node) =>
      node.type === "CallExpression" && isIdentifier(node.callee, "expect"),
  );

/** The rules judge what a change touched until their rollout ends. */
const enforced = (context: Context, { range: [start, end] }: Ranged) => {
  const file = filenameForContext(context);
  const lineAt = (index: number) =>
    context.sourceCode.getLocFromIndex(index).line;
  for (let line = lineAt(start); line <= lineAt(end); line += 1) {
    if (guardEnforcesLine({ guard: "e2e-proven-presence", file, line })) {
      return true;
    }
  }
  return false;
};

export default {
  meta: { name: "e2e-proven-presence" },
  rules: {
    "no-absence-before-render": {
      meta: {
        type: "problem",
        messages: {
          seeFirst:
            'This passes on an empty page: the navigation above returns at waitUntil: "commit", before anything is drawn. First wait for something a person sees on the loaded page (await expect(heading).toBeVisible()), then check that this is absent.',
        },
      },
      createOnce(context) {
        return {
          BlockStatement(node) {
            const body: readonly unknown[] = node.body;
            const statements = body.filter(isAstNode);
            for (const [index, statement] of statements.entries()) {
              if (!isCommitNavigation(statement)) {
                continue;
              }
              for (const next of statements.slice(index + 1)) {
                const call = awaitedCall(next);
                if (call && isAbsenceCheck(call)) {
                  if (enforced(context, statement) || enforced(context, next)) {
                    context.report({ node: next, messageId: "seeFirst" });
                  }
                } else if (!drawsNothing(next)) {
                  break;
                }
              }
            }
          },
        };
      },
    },
    "no-assertion-behind-visibility": {
      meta: {
        type: "problem",
        messages: {
          alwaysAssert:
            "isVisible() answers at once, so this assertion is skipped whenever the element is late or missing. Assert the expected state directly with await expect(locator), or move the assertion after the branch.",
        },
      },
      createOnce(context) {
        return {
          IfStatement(node) {
            if (!everyNode(node.test).some(isVisibilityQuestion)) {
              return;
            }
            const assertions = [node.consequent, node.alternate].flatMap(
              assertionsIn,
            );
            if (
              assertions.length > 0 &&
              [node.test, ...assertions].some((part) => enforced(context, part))
            ) {
              context.report({ node: node.test, messageId: "alwaysAssert" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
