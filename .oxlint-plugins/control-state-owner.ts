// A `Button` is off in one of two forms: natively (`disabled`), or, when it
// says why or must keep focus, with `aria-disabled` alone. A test that reads
// one attribute to learn that a control is on is right only for the form it
// thought of: for the other, "wait until it is on" waits for nothing, and the
// press that follows is swallowed.
//
// Flagged, in tests of apps/web:
//   control.hasAttribute("disabled")
//   control.getAttribute("disabled")
//   expect(control.getAttribute("aria-disabled")).toBeNull()
//   expect(control.getAttribute("aria-disabled")).not.toBe("true")
//   control.getAttribute("aria-disabled") !== "true"
// Allowed: `isDisabledControl` and `pressWhenEnabled` from
// apps/web/src/__fixtures__/disabled-control.ts; an `aria-disabled` that is
// "true", which says the control is off; and `control.matches(":disabled")`
// for a test about the native form itself.

import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import type { AstNode } from "./utils.ts";
import {
  filenameForContext,
  isAstNode,
  isIdentifier,
  memberPropertyName,
} from "./utils.ts";

const RULE_NAME = "control-state-owner";
const ATTRIBUTE_READS = new Set(["getAttribute", "hasAttribute"]);

const literalValue = (node: unknown): unknown =>
  isAstNode(node) && node.type === "Literal" ? node.value : undefined;

const argumentsOf = (call: AstNode): readonly unknown[] =>
  Array.isArray(call.arguments) ? call.arguments : [];

/** Whether the read `aria-disabled` is compared as "not off". */
const isReadAsEnabled = (read: AstNode): boolean => {
  // `control?.getAttribute(…)` sits in a ChainExpression.
  const parent =
    isAstNode(read.parent) && read.parent.type === "ChainExpression"
      ? read.parent.parent
      : read.parent;
  if (!isAstNode(parent)) {
    return false;
  }
  if (parent.type === "BinaryExpression") {
    return (
      (parent.operator === "!==" && literalValue(parent.right) === "true") ||
      (parent.operator === "===" && literalValue(parent.right) === null)
    );
  }
  if (
    parent.type !== "CallExpression" ||
    !isIdentifier(parent.callee, "expect")
  ) {
    return false;
  }
  let isNegated = false;
  let member: unknown = parent.parent;
  while (isAstNode(member) && member.type === "MemberExpression") {
    if (!isIdentifier(member.property)) {
      return false;
    }
    if (member.property.name !== "not") {
      const matcher = member.parent;
      const expected = isAstNode(matcher)
        ? literalValue(argumentsOf(matcher).at(0))
        : undefined;
      return isNegated
        ? expected === "true"
        : member.property.name === "toBeNull" || expected === null;
    }
    isNegated = true;
    member = member.parent;
  }
  return false;
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          oneForm:
            "A Button that says why it is off has aria-disabled and no disabled attribute; others have disabled alone. Ask isDisabledControl, or press with pressWhenEnabled, from @/__fixtures__/disabled-control. A test about the native form reads matches(':disabled').",
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            const method = memberPropertyName(node.callee);
            if (method === null || !ATTRIBUTE_READS.has(method)) {
              return;
            }
            const attribute = literalValue(argumentsOf(node).at(0));
            if (
              attribute !== "disabled" &&
              !(attribute === "aria-disabled" && isReadAsEnabled(node))
            ) {
              return;
            }
            // First-week rollout: only reads on lines this change touched
            // (scripts/guard-rollouts/control-state-owner.json).
            if (
              guardEnforcesLine({
                guard: RULE_NAME,
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(node.range[0]).line,
              })
            ) {
              context.report({ node, messageId: "oneForm" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
