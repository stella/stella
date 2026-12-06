// A shared primitive renders in every language the product ships, so the
// accessible text it announces comes from the consumer's translations: a
// required label prop, never a string written into the primitive. Flags an
// `aria-label` or `aria-valuetext` (JSX attribute or props-object key) whose
// value is, or can evaluate to, a literal containing a letter. Composed
// values such as `${label}: ${reason}` stay allowed: their words come from
// the props.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { getPropertyName, isAstNode, jsxName } from "./utils.ts";

const ANNOUNCED_ATTRIBUTES = new Set(["aria-label", "aria-valuetext"]);
const HAS_LETTER = /\p{L}/u;

const quasiText = (quasi: unknown): string => {
  if (!isAstNode(quasi)) {
    return "";
  }
  const value = quasi.value;
  return typeof value === "object" &&
    value !== null &&
    "cooked" in value &&
    typeof value.cooked === "string"
    ? value.cooked
    : "";
};

// Whether the expression can produce text written in the source: a string
// literal, a template literal with words outside its placeholders, or either
// branch of a conditional or logical expression.
const writesLiteralText = (node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" && HAS_LETTER.test(node.value);
    case "TemplateLiteral":
      return (
        Array.isArray(node.quasis) &&
        node.quasis.some((quasi) => HAS_LETTER.test(quasiText(quasi)))
      );
    case "JSXExpressionContainer":
      return writesLiteralText(node.expression);
    case "ConditionalExpression":
      return (
        writesLiteralText(node.consequent) || writesLiteralText(node.alternate)
      );
    case "LogicalExpression":
      return writesLiteralText(node.left) || writesLiteralText(node.right);
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "ParenthesizedExpression":
      return writesLiteralText(node.expression);
    default:
      return false;
  }
};

export default eslintCompatPlugin({
  meta: { name: "no-literal-aria-label" },
  rules: {
    "no-literal-aria-label": {
      meta: {
        type: "problem",
        messages: {
          literalName:
            "`{{attribute}}` is written in one language here. Take the text from a required label prop (or a labels object) that the consumer fills from its translations.",
        },
      },
      createOnce(context) {
        return {
          JSXAttribute(node) {
            if (!isAstNode(node)) {
              return;
            }
            const attribute = jsxName(node.name);
            if (
              attribute === null ||
              !ANNOUNCED_ATTRIBUTES.has(attribute) ||
              !writesLiteralText(node.value)
            ) {
              return;
            }
            context.report({
              node,
              messageId: "literalName",
              data: { attribute },
            });
          },
          Property(node) {
            if (!isAstNode(node) || node.computed === true) {
              return;
            }
            const attribute = getPropertyName(node.key);
            if (
              attribute === null ||
              !ANNOUNCED_ATTRIBUTES.has(attribute) ||
              !writesLiteralText(node.value)
            ) {
              return;
            }
            context.report({
              node,
              messageId: "literalName",
              data: { attribute },
            });
          },
        };
      },
    },
  },
});
