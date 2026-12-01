// Table cells and heads, dialog, sheet, alert dialog and popover titles, input
// group text and court badges set a `leading-*` for their own type size. A
// caller's `className` that changes the size keeps that leading: tailwind-merge
// 3.7.1 merges the two as Tailwind v4 applies them, so a smaller size under
// `leading-none` clips inline content in a truncated cell. A caller that sets a
// size states the line height it wants with it.
//
// Flagged:
//   <TableCell className="text-xs" />
//   <PopoverTitle className={cn("text-sm font-medium", extra)} />
// Allowed:
//   <TableCell className="text-xs leading-(--text-xs--line-height)" />
//   <DialogTitle className="text-base leading-tight" />
//   <PopoverTitle className="text-sm/5" />
//   <TableCell className="sm:text-sm" />  (a variant size keeps the base leading)
//
// Syntactic: strings in the attribute, its conditionals, templates and
// cn()/clsx() arguments. Imported class constants, column configs passed
// through a variable and component aliases are out of reach. The fix adds the
// size's own line height after a bare scale size in a plain string attribute.

import { eslintCompatPlugin } from "@oxlint/plugins";

import type { AstNode } from "./utils.ts";
import {
  classTokens,
  filenameForContext,
  isAstNode,
  isIdentifier,
  jsxName,
  staticStringValue,
} from "./utils.ts";

const PRIMITIVES: ReadonlySet<string> = new Set([
  "AlertDialogTitle",
  "CourtBadge",
  "DialogTitle",
  "InputGroupText",
  "PopoverTitle",
  "SheetTitle",
  "TableCell",
  "TableHead",
]);

const SCALE_SIZES: ReadonlySet<string> = new Set([
  "3xs",
  "2xs",
  "xs",
  "sm",
  "base",
  "lg",
  "xl",
  "2xl",
  "3xl",
  "4xl",
  "5xl",
  "6xl",
  "7xl",
  "8xl",
  "9xl",
]);

const ARBITRARY_SIZE = /^text-\[(?:length:)?[\d.]+(?:px|rem|em)\]$/u;

const bareToken = (token: string): string => token.replaceAll("!", "");

/** A size utility without a variant prefix or `/line-height` modifier. */
const isBareFontSize = (token: string): boolean => {
  const bare = bareToken(token);
  if (bare.includes(":") || bare.includes("/")) {
    return false;
  }
  return (
    (bare.startsWith("text-") && SCALE_SIZES.has(bare.slice(5))) ||
    ARBITRARY_SIZE.test(bare)
  );
};

const isBareLeading = (token: string): boolean => {
  const bare = bareToken(token);
  return !bare.includes(":") && bare.startsWith("leading-");
};

const templateElementString = (node: AstNode): string | null => {
  const value = node.value;
  if (typeof value !== "object" || value === null || !("raw" in value)) {
    return null;
  }
  if ("cooked" in value && typeof value.cooked === "string") {
    return value.cooked;
  }
  return typeof value.raw === "string" ? value.raw : null;
};

/** Every static class string the attribute value can contribute. */
const classStrings = (node: unknown): string[] => {
  const value = staticStringValue(node);
  if (value !== null) {
    return [value];
  }
  if (!isAstNode(node)) {
    return [];
  }
  switch (node.type) {
    case "JSXExpressionContainer":
      return classStrings(node.expression);
    case "ConditionalExpression":
      return [
        ...classStrings(node.consequent),
        ...classStrings(node.alternate),
      ];
    case "LogicalExpression":
      return classStrings(node.right);
    case "TemplateLiteral": {
      const quasis = Array.isArray(node.quasis) ? node.quasis : [];
      const expressions = Array.isArray(node.expressions)
        ? node.expressions
        : [];
      return [
        ...quasis.flatMap((part) => {
          const text = isAstNode(part) ? templateElementString(part) : null;
          return text === null ? [] : [text];
        }),
        ...expressions.flatMap(classStrings),
      ];
    }
    case "CallExpression":
      return (isIdentifier(node.callee, "cn") ||
        isIdentifier(node.callee, "clsx")) &&
        Array.isArray(node.arguments)
        ? node.arguments.flatMap(classStrings)
        : [];
    default:
      return [];
  }
};

const classNameAttribute = (openingElement: AstNode): AstNode | null => {
  const attributes = Array.isArray(openingElement.attributes)
    ? openingElement.attributes
    : [];
  return (
    attributes.find(
      (attribute): attribute is AstNode =>
        isAstNode(attribute) &&
        attribute.type === "JSXAttribute" &&
        jsxName(attribute.name) === "className",
    ) ?? null
  );
};

export default eslintCompatPlugin({
  meta: { name: "primitive-size-needs-leading" },
  rules: {
    "primitive-size-needs-leading": {
      meta: {
        type: "problem",
        fixable: "code",
        messages: {
          sizeWithoutLeading:
            "This primitive sets a line height for its own size and keeps it under a caller's text size. Say the line height with the size: `leading-(--text-xs--line-height)` for the size's own, or a `leading-*` / `text-xs/5` of your choice.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return filenameForContext(context).endsWith(".tsx");
          },
          JSXOpeningElement(node) {
            if (
              !isAstNode(node) ||
              !isAstNode(node.name) ||
              node.name.type !== "JSXIdentifier" ||
              typeof node.name.name !== "string" ||
              !PRIMITIVES.has(node.name.name)
            ) {
              return;
            }
            const attribute = classNameAttribute(node);
            if (attribute === null) {
              return;
            }
            const tokens = classStrings(attribute.value).flatMap(classTokens);
            if (!tokens.some(isBareFontSize) || tokens.some(isBareLeading)) {
              return;
            }
            context.report({
              node: attribute,
              messageId: "sizeWithoutLeading",
              fix: (fixer) => {
                const valueNode = attribute.value;
                if (
                  !isAstNode(valueNode) ||
                  valueNode.type !== "Literal" ||
                  typeof valueNode.value !== "string"
                ) {
                  return null;
                }
                const raw = context.sourceCode.getText(valueNode);
                const quote = raw.at(0);
                if ((quote !== '"' && quote !== "'") || raw.includes("\\")) {
                  return null;
                }
                const literalTokens = classTokens(valueNode.value);
                const sizes = literalTokens.filter(isBareFontSize);
                const size = sizes.at(0);
                if (
                  sizes.length !== 1 ||
                  size === undefined ||
                  !SCALE_SIZES.has(bareToken(size).slice(5))
                ) {
                  return null;
                }
                const leading = `leading-(--${bareToken(size)}--line-height)`;
                const fixed = literalTokens.flatMap((token) =>
                  token === size ? [token, leading] : [token],
                );
                return fixer.replaceText(
                  valueNode,
                  `${quote}${fixed.join(" ")}${quote}`,
                );
              },
            });
          },
        };
      },
    },
  },
});
