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
// We rely on the readonly tuple contract. Deliberate mutation through
// Object.assign or another alias is outside this syntactic check.
// A spread into apply can shift the list slot, so report even a fixed pair.
// Anything else fails closed: imports, plain arrays, a `const` aliasing
// another binding, tuples typed without `as const`. The analysis is
// syntactic, so a list it cannot prove bounded is a hit.
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isSingleAssignment,
  isUnshadowedGlobalIdentifier,
  memberPropertyName,
  resolveVariable,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-spread-into-call";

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

const mutators = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "fill",
  "sort",
  "reverse",
  "copyWithin",
]);

const writesList = (identifier: unknown): boolean => {
  if (!isAstNode(identifier)) {
    return false;
  }
  const member = identifier.parent;
  if (
    !isAstNode(member) ||
    member.type !== "MemberExpression" ||
    member.object !== identifier
  ) {
    return false;
  }
  const use = member.parent;
  if (!isAstNode(use)) {
    return false;
  }
  return (
    (use.type === "AssignmentExpression" && use.left === member) ||
    use.type === "UpdateExpression" ||
    (use.type === "UnaryExpression" && use.operator === "delete") ||
    (use.type === "CallExpression" &&
      use.callee === member &&
      mutators.has(memberPropertyName(member) ?? ""))
  );
};

const directRest = (rest: AstNode): boolean => {
  const fn = rest.parent;
  return (
    rest.type === "RestElement" &&
    isAstNode(fn) &&
    Array.isArray(fn.params) &&
    fn.params.includes(rest)
  );
};

const isBoundedList = (
  context: Context,
  input: unknown,
  seen: ReadonlySet<unknown> = new Set(),
): boolean => {
  const node = unwrapExpression(input);
  if (!node || seen.has(node)) {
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
  if (variable === null) {
    return node.name === "arguments";
  }
  if (node.name === "arguments") {
    // The implicit binding has no declaration; a local `arguments` does.
    return variable.defs.length === 0;
  }
  if (variable.defs.length !== 1) {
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
      isSingleAssignment(variable) &&
      isBoundedList(context, constTupleLiteral(declarator.init), visited)
    );
  }
  return (
    definition?.type === "Parameter" &&
    isAstNode(definition.name) &&
    isAstNode(definition.name.parent) &&
    directRest(definition.name.parent) &&
    !variable.references.some(({ identifier }) => writesList(identifier)) &&
    isSingleAssignment(variable)
  );
};

const globalReflect = (context: Context, receiver: unknown): boolean => {
  const object = unwrapExpression(receiver);
  if (isIdentifier(object, "Reflect")) {
    return isUnshadowedGlobalIdentifier(context, object);
  }
  return (
    object?.type === "MemberExpression" &&
    memberPropertyName(object) === "Reflect" &&
    isIdentifier(object.object, "globalThis") &&
    isUnshadowedGlobalIdentifier(context, object.object)
  );
};

const isApply = (callee: unknown) =>
  isAstNode(callee) &&
  callee.type === "MemberExpression" &&
  memberPropertyName(callee) === "apply";

/** The argument a call hands over as its argument list, if it has one. */
const appliedList = (context: Context, node: AstNode): unknown => {
  const { callee } = node;
  const args: unknown = node.arguments;
  if (
    !isAstNode(callee) ||
    !isApply(callee) ||
    !Array.isArray(args) ||
    args.some((arg) => isAstNode(arg) && arg.type === "SpreadElement")
  ) {
    return undefined;
  }
  if (globalReflect(context, callee.object)) {
    return args.at(2);
  }
  const list = unwrapExpression(args.at(1));
  if (
    (list?.type === "Literal" && list.value === null) ||
    (isIdentifier(list, "undefined") &&
      isUnshadowedGlobalIdentifier(context, list))
  ) {
    return undefined;
  }
  return list;
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          spread:
            "Spreading a list into call arguments passes each element as one argument, and past the engine's limit the call throws RangeError. Use pushEach, maxOf or minOf from @stll/collections, or spread a list whose size is bounded (an array literal, a const of this module bound to one `as const`, a rest parameter or `arguments`).",
          applied:
            "Applying a list as call arguments passes each element as one argument, and past the engine's limit the call throws RangeError. Loop over the list, or apply a list whose size is bounded (an array literal, a const of this module bound to one `as const`, a rest parameter or `arguments`).",
        },
      },
      createOnce(context) {
        const enforced = (node: AstNode) =>
          guardEnforcesLine({
            guard: RULE_NAME,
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
                (isApply(node.callee) ||
                  !isBoundedList(context, argument.argument)) &&
                enforced(argument)
              ) {
                context.report({ node: argument, messageId: "spread" });
              }
            }
          }
          const list = appliedList(context, node);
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
