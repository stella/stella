// A spread in call arguments passes every element as one argument, and an
// engine takes only so many: past its limit (in Bun between half a million
// and a million) the call throws RangeError. `push(...xs)`,
// `Math.max(...xs)` and `String.fromCharCode(...codes)` work in every test
// and fail on the one input long enough, so the size of a spread list is
// proven, not assumed.
//
// Flags a spread argument of a call or `new`, and the list handed to
// `fn.apply(thisArg, list)` or `Reflect.apply(fn, thisArg, list)`, unless
// that list is bounded: an array literal (whose own spreads are bounded), a
// rest parameter never reassigned, or the implicit `arguments`. Both of the
// last two hold what one call already passed. Anything else fails closed,
// tuples included: the analysis is syntactic.
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifierReference,
  isSingleAssignment,
  resolveVariable,
} from "./utils.ts";

const GUARD = "no-spread-into-call";

const isBoundedList = (context: Context, node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }
  if (node.type === "ArrayExpression") {
    const elements: unknown = node.elements;
    return (
      Array.isArray(elements) &&
      elements.every(
        (element: unknown) =>
          element === null ||
          !isAstNode(element) ||
          element.type !== "SpreadElement" ||
          isBoundedList(context, element.argument),
      )
    );
  }
  if (!isIdentifierReference(node)) {
    return false;
  }
  const variable = resolveVariable(context, node);
  if (node.name === "arguments") {
    // The implicit binding has no declaration; a local `arguments` does.
    return variable === null || variable.defs.length === 0;
  }
  const definition = variable?.defs.at(0);
  return (
    variable !== null &&
    variable.defs.length === 1 &&
    definition?.type === "Parameter" &&
    isAstNode(definition.name) &&
    isAstNode(definition.name.parent) &&
    definition.name.parent.type === "RestElement" &&
    isSingleAssignment(variable)
  );
};

/** The argument a call hands over as its argument list, if it has one. */
const appliedList = (node: AstNode): unknown => {
  const { callee } = node;
  if (!isAstNode(callee) || callee.type !== "MemberExpression") {
    return undefined;
  }
  if (
    callee.computed === true ||
    getPropertyName(callee.property) !== "apply"
  ) {
    return undefined;
  }
  const args: unknown = node.arguments;
  if (!Array.isArray(args)) {
    return undefined;
  }
  const isReflect =
    isAstNode(callee.object) &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Reflect";
  // `fn.apply(thisArg)` passes no list; `Reflect.apply` always takes one.
  return isReflect ? args.at(2) : args.length >= 2 ? args.at(1) : undefined;
};

export default {
  meta: { name: GUARD },
  rules: {
    [GUARD]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          spread:
            "Spreading a list into call arguments passes each element as one argument, and past the engine's limit the call throws RangeError. Append in a loop, take Math.max/min with reduce, or pass a list whose size is bounded (an array literal, a rest parameter or `arguments`).",
          applied:
            "Applying a list as call arguments passes each element as one argument, and past the engine's limit the call throws RangeError. Loop over the list, or apply a list whose size is bounded (an array literal, a rest parameter or `arguments`).",
        },
      },
      createOnce(context) {
        // The changed-lines rollout reports a site only on a line this change
        // touches; after it expires every site counts.
        const enforced = (node: AstNode) =>
          guardEnforcesLine({
            guard: GUARD,
            file: filenameForContext(context),
            line: context.sourceCode.getLocFromIndex(node.range[0]).line,
          });
        const check = (node: unknown) => {
          if (!isAstNode(node)) {
            return;
          }
          const args: unknown = node.arguments;
          if (Array.isArray(args)) {
            for (const argument of args) {
              if (
                isAstNode(argument) &&
                argument.type === "SpreadElement" &&
                !isBoundedList(context, argument.argument) &&
                enforced(argument)
              ) {
                context.report({ node: argument, messageId: "spread" });
              }
            }
          }
          const list = appliedList(node);
          if (
            isAstNode(list) &&
            !isBoundedList(context, list) &&
            enforced(list)
          ) {
            context.report({ node: list, messageId: "applied" });
          }
        };
        return { CallExpression: check, NewExpression: check };
      },
    },
  },
} satisfies Plugin;
