// A spread in call arguments passes every element as one argument, and an
// engine takes only so many: past its limit (in Bun between half a million
// and a million) the call throws RangeError. `push(...xs)`,
// `Math.max(...xs)` and `String.fromCharCode(...codes)` work in every test
// and fail on the one input long enough, so the size of a spread list is
// proven, not assumed.
//
// Flags a spread argument of a call or `new`, and the list handed to
// `fn.apply(thisArg, list)` or `Reflect.apply(fn, thisArg, list)`, unless
// that list is bounded:
// - an array literal whose own spreads are bounded;
// - a `const` of this module bound once to such a literal with `as const`
//   (optionally checked with `satisfies`): the readonly tuple type forbids
//   growing it, so its size is the literal's;
// - a rest parameter never reassigned, or the implicit `arguments`: each
//   holds what one call passed, and that call's own spread is checked where
//   it is written.
// Anything else fails closed: imports, plain arrays, a `const` aliasing
// another binding, tuples typed without `as const`. The analysis is
// syntactic, so a list it cannot prove bounded is a hit.
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isSingleAssignment,
  resolveVariable,
} from "./utils.ts";

const GUARD = "no-spread-into-call";

/**
 * The array literal of `[...] as const`, also under `satisfies`. A plain
 * `satisfies readonly [...]` leaves the binding a mutable array or tuple, so
 * it proves nothing.
 */
const constTupleLiteral = (init: unknown): unknown => {
  const asserted =
    isAstNode(init) && init.type === "TSSatisfiesExpression"
      ? init.expression
      : init;
  if (
    !isAstNode(asserted) ||
    asserted.type !== "TSAsExpression" ||
    !isAstNode(asserted.typeAnnotation) ||
    asserted.typeAnnotation.type !== "TSTypeReference" ||
    !isIdentifier(asserted.typeAnnotation.typeName, "const")
  ) {
    return undefined;
  }
  const { expression } = asserted;
  return isAstNode(expression) && expression.type === "ArrayExpression"
    ? expression
    : undefined;
};

const isBoundedList = (
  context: Context,
  node: unknown,
  seen: ReadonlySet<unknown> = new Set(),
): boolean => {
  if (!isAstNode(node) || seen.has(node)) {
    return false;
  }
  const visited = new Set(seen).add(node);
  if (node.type === "ArrayExpression") {
    const elements: unknown = node.elements;
    return (
      Array.isArray(elements) &&
      elements.every(
        (element: unknown) =>
          element === null ||
          !isAstNode(element) ||
          element.type !== "SpreadElement" ||
          isBoundedList(context, element.argument, visited),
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
  if (variable === null || variable.defs.length !== 1) {
    return false;
  }
  const definition = variable.defs.at(0);
  if (definition?.type === "Variable") {
    const { node: declarator, parent } = definition;
    return (
      isAstNode(parent) &&
      parent.kind === "const" &&
      isAstNode(declarator) &&
      declarator.type === "VariableDeclarator" &&
      isIdentifier(declarator.id) &&
      isBoundedList(context, constTupleLiteral(declarator.init), visited)
    );
  }
  return (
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
            "Spreading a list into call arguments passes each element as one argument, and past the engine's limit the call throws RangeError. Append in a loop (a parser appends with pushEach), take Math.max/min in a loop from -Infinity/Infinity, or spread a list whose size is bounded (an array literal, a const of this module bound to one `as const`, a rest parameter or `arguments`).",
          applied:
            "Applying a list as call arguments passes each element as one argument, and past the engine's limit the call throws RangeError. Loop over the list, or apply a list whose size is bounded (an array literal, a const of this module bound to one `as const`, a rest parameter or `arguments`).",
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
