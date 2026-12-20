import { eslintCompatPlugin } from "@oxlint/plugins";
// Whether a keystroke typed a character is decided by `typedCharacter` in
// `@stll/ui/typed-character`. Code that reasons about Alt/AltGraph itself
// keeps getting the layouts wrong: macOS layouts type "@", "{" and "|" with
// Option (Chrome never reports AltGraph there) and Windows AltGr arrives as
// Ctrl+Alt, so a handler that treats any Alt as a shortcut drops real text.
//
// Heuristic, per function (nested functions are judged on their own): it
// reads `.altKey` or calls `getModifierState("AltGraph")`, and it compares a
// `.key` read with a one-character, non-whitespace string literal (`===`,
// `!==`, a switch case), tests `.key.length === 1` / `!== 1`, or uses
// a literal character array with `.includes(event.key)`. A function requiring
// the Mod chord,
// `metaKey || ctrlKey` negated (`if (!(e.metaKey || e.ctrlKey)) return`) or as
// an `&&` operand, is a command shortcut and stays exempt.
// Known limits: destructured/aliased event fields, computed property reads,
// constants standing for character literals, codePointAt/regex predicates,
// and interprocedural checks require binding or data-flow analysis. The Mod
// exemption is function-wide; an unrelated Mod shortcut can hide a text veto.
// This heuristic cannot distinguish intentional unmodified character shortcuts
// from text input; named shortcut bindings currently avoid that ambiguity.

import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isStringLiteral,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const HELPER_FILE = "packages/ui/src/lib/typed-character.ts";

const EQUALITY_OPERATORS = new Set(["===", "!==", "==", "!="]);

const COMMAND_MODIFIERS = ["ctrlKey", "metaKey"] as const;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Space is excluded: it doubles as the activation key of buttons and cards.
const isSingleCharacterLiteral = (node: unknown): boolean => {
  if (!isStringLiteral(node) || node.value.trim() === "") {
    return false;
  }
  const first = graphemes.segment(node.value)[Symbol.iterator]().next();
  return !first.done && first.value.segment === node.value;
};

const memberName = (node: unknown): string | null => {
  const expression = unwrapExpression(node);
  if (expression?.type !== "MemberExpression" || expression.computed) {
    return null;
  }
  return getPropertyName(expression.property);
};

/** `x.metaKey`, or a destructured `metaKey` binding. */
const modifierName = (node: unknown): string | null => {
  const expression = unwrapExpression(node);
  return isIdentifier(expression) ? expression.name : memberName(expression);
};

const isKeyRead = (node: unknown): boolean => memberName(node) === "key";

const isAltGraphQuery = (node: AstNode): boolean => {
  if (node.type !== "CallExpression" || !Array.isArray(node.arguments)) {
    return false;
  }
  const [modifier] = node.arguments;
  return (
    memberName(node.callee) === "getModifierState" &&
    isStringLiteral(modifier) &&
    modifier.value === "AltGraph"
  );
};

const isKeyLengthOne = (left: unknown, right: unknown): boolean => {
  const expression = unwrapExpression(left);
  return (
    expression?.type === "MemberExpression" &&
    memberName(expression) === "length" &&
    isKeyRead(expression.object) &&
    isAstNode(right) &&
    right.type === "Literal" &&
    right.value === 1
  );
};

const comparesTypedCharacter = (node: AstNode): boolean => {
  if (node.type === "CallExpression" && Array.isArray(node.arguments)) {
    const callee = unwrapExpression(node.callee);
    const array =
      callee?.type === "MemberExpression"
        ? unwrapExpression(callee.object)
        : null;
    return (
      memberName(callee) === "includes" &&
      array?.type === "ArrayExpression" &&
      Array.isArray(array.elements) &&
      array.elements.length > 0 &&
      array.elements.every(isSingleCharacterLiteral) &&
      node.arguments.length === 1 &&
      isKeyRead(node.arguments.at(0))
    );
  }
  if (node.type === "SwitchStatement") {
    return (
      isKeyRead(node.discriminant) &&
      Array.isArray(node.cases) &&
      node.cases.some(
        (switchCase) =>
          isAstNode(switchCase) && isSingleCharacterLiteral(switchCase.test),
      )
    );
  }
  if (
    node.type !== "BinaryExpression" ||
    typeof node.operator !== "string" ||
    !EQUALITY_OPERATORS.has(node.operator)
  ) {
    return false;
  }
  const { left, right } = node;
  return (
    (isKeyRead(left) && isSingleCharacterLiteral(right)) ||
    (isKeyRead(right) && isSingleCharacterLiteral(left)) ||
    isKeyLengthOne(left, right) ||
    isKeyLengthOne(right, left)
  );
};

const isOrChain = (node: unknown): boolean =>
  isAstNode(node) &&
  node.type === "LogicalExpression" &&
  node.operator === "||";

const orOperands = (node: unknown): unknown[] => {
  const expression = unwrapExpression(node);
  if (expression === null || !isOrChain(expression)) {
    return [expression];
  }
  return [...orOperands(expression.left), ...orOperands(expression.right)];
};

const outerParent = (node: AstNode) => {
  let parent = node.parent;
  while (isAstNode(parent) && parent.type === "ParenthesizedExpression") {
    parent = parent.parent;
  }
  return isAstNode(parent) ? parent : null;
};

/** A whole `metaKey || ctrlKey` chain, negated or required by `&&`. */
const requiresModChord = (node: AstNode): boolean => {
  if (!isOrChain(node)) {
    return false;
  }
  const parent = outerParent(node);
  if (isOrChain(parent)) {
    return false;
  }
  const names = orOperands(node).map(modifierName);
  if (
    names.length !== COMMAND_MODIFIERS.length ||
    !COMMAND_MODIFIERS.every((modifier) => names.includes(modifier))
  ) {
    return false;
  }
  return (
    (parent?.type === "UnaryExpression" && parent.operator === "!") ||
    (parent?.type === "LogicalExpression" && parent.operator === "&&")
  );
};

type Handler = {
  readsAlt: boolean;
  checksCharacter: boolean;
  requiresMod: boolean;
};

export default eslintCompatPlugin({
  meta: { name: "no-hand-rolled-typed-character" },
  rules: {
    "no-hand-rolled-typed-character": {
      meta: {
        type: "problem",
        messages: {
          handRolledTypedCharacter:
            "Decide which character a keystroke typed with typedCharacter from @stll/ui/typed-character. Hand-rolled Alt/AltGraph checks drop Option-typed characters on macOS layouts and AltGr characters on Windows.",
        },
      },
      createOnce(context) {
        // Use the linter's traversal. Each nested handler owns its own evidence.
        const handlers: Handler[] = [];
        const enter = () => {
          handlers.push({
            readsAlt: false,
            checksCharacter: false,
            requiresMod: false,
          });
        };
        const exit = (node: unknown) => {
          const handler = handlers.pop();
          if (
            handler?.readsAlt &&
            handler.checksCharacter &&
            !handler.requiresMod &&
            isAstNode(node)
          ) {
            context.report({ node, messageId: "handRolledTypedCharacter" });
          }
        };
        const inspect = (node: unknown) => {
          const handler = handlers.at(-1);
          if (
            handler === undefined ||
            handler.requiresMod ||
            !isAstNode(node)
          ) {
            return;
          }
          if (node.type === "LogicalExpression") {
            handler.requiresMod = requiresModChord(node);
            return;
          }
          handler.readsAlt ||=
            memberName(node) === "altKey" || isAltGraphQuery(node);
          handler.checksCharacter ||= comparesTypedCharacter(node);
        };
        return {
          before() {
            handlers.length = 0;
            if (filenameForContext(context).endsWith(HELPER_FILE)) {
              return false;
            }
            const text = context.sourceCode.text;
            return (
              text.includes("altKey") ||
              text.includes("getModifierState") ||
              text.includes("\\u")
            );
          },
          ArrowFunctionExpression: enter,
          "ArrowFunctionExpression:exit": exit,
          FunctionDeclaration: enter,
          "FunctionDeclaration:exit": exit,
          FunctionExpression: enter,
          "FunctionExpression:exit": exit,
          MemberExpression: inspect,
          CallExpression: inspect,
          LogicalExpression: inspect,
          BinaryExpression: inspect,
          SwitchStatement: inspect,
        };
      },
    },
  },
});
