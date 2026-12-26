// A `Button` is off in one of two forms: natively (`disabled`), or, when it
// says why or must keep focus, with `aria-disabled` alone. A test that reads
// one attribute to learn that a control is on is right only for the form it
// thought of: for the other, "wait until it is on" waits for nothing, and the
// press that follows is swallowed.
//
// Flagged, in tests of apps/web:
//   control.hasAttribute("disabled"), control.getAttribute("disabled")
//   control.hasAttribute("aria-disabled"), which "false" also satisfies
//   expect(control.disabled), in a DOM test and not of a <fieldset>
//   expect(control.getAttribute("aria-disabled")).toBeNull(), .toBeFalsy()
//   expect(control.getAttribute("aria-disabled")).not.toBe("true")
//   control.getAttribute("aria-disabled") !== "true", !control.getAttribute(…)
//   pressWhenEnabled(() => control): an element found before is not looked for
// Allowed: `isDisabledControl` and `pressWhenEnabled` from
// apps/web/src/__fixtures__/disabled-control.ts; an `aria-disabled` that is
// "true", which says the control is off; and `control.matches(":disabled")`
// for a test about the native form itself.

import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import type { AstNode } from "./utils.ts";
import {
  everyNode,
  filenameForContext,
  isAstNode,
  isIdentifier,
  memberPropertyName,
} from "./utils.ts";

const RULE_NAME = "control-state-owner";

const literalValue = (node: unknown): unknown =>
  isAstNode(node) && node.type === "Literal" ? node.value : undefined;

const argumentsOf = (call: AstNode): readonly unknown[] =>
  Array.isArray(call.arguments) ? call.arguments : [];

/** The node around `node`; `a?.b()` sits in a ChainExpression. */
const surrounding = (node: AstNode): AstNode | null => {
  const { parent } = node;
  if (!isAstNode(parent)) {
    return null;
  }
  return parent.type === "ChainExpression" ? surrounding(parent) : parent;
};

const isExpectCall = (node: AstNode | null): node is AstNode =>
  node?.type === "CallExpression" && isIdentifier(node.callee, "expect");

/** What an `expect(…)` call is held against. */
const matcherOf = (expectCall: AstNode) => {
  let isNegated = false;
  let member: unknown = expectCall.parent;
  while (isAstNode(member) && member.type === "MemberExpression") {
    const name = memberPropertyName(member);
    if (name !== "not") {
      return {
        name,
        isNegated,
        expected: isAstNode(member.parent)
          ? literalValue(argumentsOf(member.parent).at(0))
          : undefined,
      };
    }
    isNegated = true;
    member = member.parent;
  }
  return null;
};

/** Whether the read value of `aria-disabled` is taken as "not off". */
const isReadAsEnabled = (read: AstNode): boolean => {
  const around = surrounding(read);
  if (around === null) {
    return false;
  }
  if (around.type === "UnaryExpression") {
    return around.operator === "!";
  }
  if (around.type === "BinaryExpression") {
    const value = literalValue(around.right);
    switch (around.operator) {
      case "!==":
      case "!=":
        return value === "true";
      case "===":
      case "==":
        return value === null || value === "false";
      default:
        return false;
    }
  }
  const matcher = isExpectCall(around) ? matcherOf(around) : null;
  if (matcher === null) {
    return false;
  }
  const { expected, isNegated, name } = matcher;
  return isNegated
    ? expected === "true" || name === "toBeTruthy"
    : name === "toBeNull" ||
        name === "toBeFalsy" ||
        expected === null ||
        expected === "false";
};

const readsOneForm = (call: AstNode): boolean => {
  const method = memberPropertyName(call.callee);
  const attribute = literalValue(argumentsOf(call).at(0));
  if (method !== "getAttribute" && method !== "hasAttribute") {
    return false;
  }
  return (
    attribute === "disabled" ||
    (attribute === "aria-disabled" &&
      (method === "hasAttribute" || isReadAsEnabled(call)))
  );
};

/** Whether `pressWhenEnabled` gets a function that looks for nothing. */
const pressesFoundControl = (call: AstNode): boolean => {
  const find = argumentsOf(call).at(0);
  return (
    isIdentifier(call.callee, "pressWhenEnabled") &&
    isAstNode(find) &&
    find.type === "ArrowFunctionExpression" &&
    ![...everyNode(find)].some(({ type }) => type === "CallExpression")
  );
};

const isFieldset = (node: unknown): boolean =>
  isAstNode(node) &&
  (node.type === "ChainExpression"
    ? isFieldset(node.expression)
    : node.type === "CallExpression" &&
      memberPropertyName(node.callee) === "closest" &&
      literalValue(argumentsOf(node).at(0)) === "fieldset");

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          foundBefore:
            "This control was found before the wait, and a later render may have replaced it. Hand pressWhenEnabled a function that looks for it: () => screen.getByRole(…).",
          oneForm:
            "A Button that says why it is off has aria-disabled and no disabled attribute; others have disabled alone. Ask isDisabledControl, or press with pressWhenEnabled, from @/__fixtures__/disabled-control. A test about the native form reads matches(':disabled').",
        },
      },
      createOnce(context) {
        let file = "";
        // First-week rollout: only reads on lines this change touched
        // (scripts/guard-rollouts/control-state-owner.json).
        const report = (
          node: AstNode,
          messageId: "foundBefore" | "oneForm",
        ) => {
          const { line } = context.sourceCode.getLocFromIndex(node.range[0]);
          if (guardEnforcesLine({ guard: RULE_NAME, file, line })) {
            context.report({ node, messageId });
          }
        };
        return {
          before() {
            file = filenameForContext(context);
          },
          CallExpression(node) {
            if (!isAstNode(node)) {
              return;
            }
            if (readsOneForm(node)) {
              report(node, "oneForm");
            } else if (pressesFoundControl(node)) {
              report(node, "foundBefore");
            }
          },
          MemberExpression(node) {
            // Outside DOM tests, `disabled` is a field of some options.
            if (
              isAstNode(node) &&
              file.includes(".dom.test.") &&
              memberPropertyName(node) === "disabled" &&
              isExpectCall(surrounding(node)) &&
              !isFieldset(node.object)
            ) {
              report(node, "oneForm");
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
