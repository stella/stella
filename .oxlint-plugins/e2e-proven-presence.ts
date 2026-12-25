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
 *
 * `no-unnamed-refusal`: `expect(response.ok()).toBe(false)` and a status of at
 * least 400 also hold for a failing server or a malformed request. A journey
 * names the refusal it expects through `expectRefused`.
 *
 * `no-empty-list-pass`: `[].every(…)` is true and `[].some(…)` is false, so a
 * check for either also holds when the list came back empty.
 *
 * `no-one-shot-read`: `expect(await locator.count()).toBe(2)` reads the page
 * once, at whatever moment the machine reaches it. `expect(locator)` asks again
 * until the state is there. Inside `expect.poll` or `toPass` the read repeats
 * and stays allowed. A read that must not wait, such as "one shell at every
 * moment", is kept in a constant whose name says what was sampled.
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

/** The parts of `expect(…).matcher(…)` and `expect(…).not.matcher(…)`. */
const readExpectation = (call: AstNode) => {
  const matcher = calledMember(call);
  const name = matcher && getPropertyName(matcher.property);
  if (!matcher || !name) {
    return null;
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
    return null;
  }
  const expected = unwrapExpression(callArguments(call).at(0));
  return {
    name,
    negated,
    actual: unwrapExpression(callArguments(subject).at(0)),
    expected: expected?.type === "Literal" ? expected.value : undefined,
  };
};

/** `expect(…).toBeHidden()`, `.toHaveCount(0)` or a negated presence check. */
const isAbsenceCheck = (call: AstNode) => {
  const expectation = readExpectation(call);
  if (expectation === null) {
    return false;
  }
  const { name, negated, expected } = expectation;
  if (negated) {
    return PRESENCE.has(name);
  }
  return name === "toBeHidden" || (name === "toHaveCount" && expected === 0);
};

const EQUALITY: ReadonlySet<string> = new Set([
  "toBe",
  "toEqual",
  "toStrictEqual",
]);

/** A check that any failed answer passes, whatever made it fail. */
const isUnnamedRefusal = (call: AstNode) => {
  const expectation = readExpectation(call);
  if (expectation === null) {
    return false;
  }
  const { name, negated, actual, expected } = expectation;
  if (!negated && name === "toBeGreaterThanOrEqual") {
    return expected === 400;
  }
  if (!negated && name === "toBeGreaterThan") {
    return expected === 399;
  }
  const refused = EQUALITY.has(name)
    ? expected === negated
    : name === (negated ? "toBeTruthy" : "toBeFalsy");
  const member =
    actual?.type === "CallExpression" ? calledMember(actual) : null;
  return (
    refused && member !== null && getPropertyName(member.property) === "ok"
  );
};

/** `every` expected true or `some` expected false: an empty list passes. */
const passesOnEmptyList = (call: AstNode) => {
  const expectation = readExpectation(call);
  if (expectation === null) {
    return false;
  }
  const { name, negated, actual, expected } = expectation;
  const member =
    actual?.type === "CallExpression" ? calledMember(actual) : null;
  const question = member && getPropertyName(member.property);
  if (question !== "every" && question !== "some") {
    return false;
  }
  const answerOfEmpty = question === "every";
  if (EQUALITY.has(name)) {
    return (
      typeof expected === "boolean" && (expected !== negated) === answerOfEmpty
    );
  }
  const truthy = name === "toBeTruthy";
  return (
    (truthy || name === "toBeFalsy") && (truthy !== negated) === answerOfEmpty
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

/** The waiting matcher for each question a locator answers at once. */
const WAITING_MATCHERS: ReadonlyMap<string, string> = new Map([
  ["allInnerTexts", "toHaveText([...])"],
  ["allTextContents", "toHaveText([...])"],
  ["count", "toHaveCount(n)"],
  ["getAttribute", "toHaveAttribute(name, value)"],
  ["innerText", "toHaveText(text)"],
  ["inputValue", "toHaveValue(value)"],
  ["isChecked", "toBeChecked()"],
  ["isDisabled", "toBeDisabled()"],
  ["isEnabled", "toBeEnabled()"],
  ["isHidden", "toBeHidden()"],
  ["isVisible", "toBeVisible()"],
  ["textContent", "toContainText(text)"],
]);

/** The locator question `expect(await locator.question())` asks, if any. */
const oneShotQuestion = (node: AstNode): string | null => {
  if (!isIdentifier(node.callee, "expect")) {
    return null;
  }
  const subject = unwrapExpression(callArguments(node).at(0));
  const call =
    subject?.type === "AwaitExpression"
      ? unwrapExpression(subject.argument)
      : null;
  const member = call?.type === "CallExpression" ? calledMember(call) : null;
  const question = member && getPropertyName(member.property);
  return typeof question === "string" && WAITING_MATCHERS.has(question)
    ? question
    : null;
};

/** Whether a callback of `expect(…).toPass()` or `expect.poll(…)` holds it. */
const isAskedAgain = (node: AstNode): boolean => {
  let inner = node;
  let outer: unknown = node.parent;
  while (isAstNode(outer)) {
    if (
      outer.type === "CallExpression" &&
      callArguments(outer).at(0) === inner &&
      inner.type.endsWith("FunctionExpression")
    ) {
      const member = calledMember(outer);
      if (
        isIdentifier(outer.callee, "expect") ||
        (member !== null &&
          isIdentifier(member.object, "expect") &&
          getPropertyName(member.property) === "poll")
      ) {
        return true;
      }
    }
    inner = outer;
    outer = outer.parent;
  }
  return false;
};

type Guard =
  | "e2e-named-refusal"
  | "e2e-nonempty-list"
  | "e2e-one-shot-read"
  | "e2e-proven-presence";

/** The rules judge what a change touched until their rollout ends. */
const enforced = (
  context: Context,
  { range: [start, end] }: Ranged,
  guard: Guard = "e2e-proven-presence",
) => {
  const file = filenameForContext(context);
  const lineAt = (index: number) =>
    context.sourceCode.getLocFromIndex(index).line;
  for (let line = lineAt(start); line <= lineAt(end); line += 1) {
    if (guardEnforcesLine({ guard, file, line })) {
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
    "no-unnamed-refusal": {
      meta: {
        type: "problem",
        messages: {
          nameIt:
            "A failing server or a malformed request passes this too. Name the refusal with expectRefused from apps/web/e2e/helpers/refusal.ts: the call, its answer, and the status 401, 403 or 404.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            if (
              isAstNode(node) &&
              isUnnamedRefusal(node) &&
              enforced(context, node, "e2e-named-refusal")
            ) {
              context.report({ node, messageId: "nameIt" });
            }
          },
        };
      },
    },
    "no-one-shot-read": {
      meta: {
        type: "problem",
        messages: {
          askAgain:
            "{{question}}() reads the page once, so this passes or fails by how fast the machine is. Use await expect(locator).{{matcher}}, which waits. If one moment is meant, keep the value in a constant that names it.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const question = isAstNode(node) ? oneShotQuestion(node) : null;
            if (
              question !== null &&
              isAstNode(node) &&
              !isAskedAgain(node) &&
              enforced(context, node, "e2e-one-shot-read")
            ) {
              context.report({
                node,
                messageId: "askAgain",
                data: {
                  question,
                  matcher: WAITING_MATCHERS.get(question) ?? "",
                },
              });
            }
          },
        };
      },
    },
    "no-empty-list-pass": {
      meta: {
        type: "problem",
        messages: {
          compareList:
            "An empty list passes this too. Compare the list itself (expect(items.map(…)).toEqual([…])), or assert its length first and then each value.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            if (
              isAstNode(node) &&
              passesOnEmptyList(node) &&
              enforced(context, node, "e2e-nonempty-list")
            ) {
              context.report({ node, messageId: "compareList" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
