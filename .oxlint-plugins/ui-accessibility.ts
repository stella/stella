import { type Context, eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  classTokens,
  everyNode,
  filenameForContext,
  jsxName,
  staticStringValue,
  templateElementRaw,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "ui-accessibility";
const FIELDS = new Set(["input", "select", "textarea", "button", "a"]);
const CONTROL = /(?:Button|Trigger|Link|Input|RowActions)$/u;
const HOVER = /(?:^|:)(?:group-)?hover(?:\/[^:]+)?:opacity-[1-9]\d*!?$/u;
const REVEAL =
  /(?:^|:)(?:group-)?focus(?:-visible|-within)?(?:\/[^:]+)?:opacity-[1-9]\d*!?$/u;
const INDICATOR =
  /(?:^|:)focus(?:-visible|-within)?:(?:(?:ring|outline)(?:-[1-9]\d*)?|(?:border|bg|shadow)-[\w/]+|underline)!?$/u;
const NO_NAME = new Set(["generic", "none", "presentation"]);

const attr = (node: ESTree.JSXOpeningElement, name: string) =>
  node.attributes.find(
    (item): item is ESTree.JSXAttribute =>
      item.type === "JSXAttribute" && jsxName(item.name) === name,
  );

const attributeExpression = ({ value }: ESTree.JSXAttribute) =>
  value?.type === "JSXExpressionContainer" ? value.expression : value;

// Combine siblings in cn() but keep the arms of a conditional exclusive.
// Discard unrelated classes before combining so styling variants don't multiply.
const alternatives = (value: unknown): string[][] => {
  const node = unwrapExpression(value);
  if (!node) {
    return [[]];
  }
  switch (node.type) {
    case "ConditionalExpression":
      return [
        ...alternatives(node.consequent),
        ...alternatives(node.alternate),
      ];
    case "LogicalExpression":
      return [
        ...(node.operator === "&&" ? [[]] : alternatives(node.left)),
        ...alternatives(node.right),
      ];
    case "CallExpression":
      return combine(node.arguments);
    case "ArrayExpression":
      return combine(node.elements);
    case "TemplateLiteral":
      return combine([
        ...(Array.isArray(node.quasis) ? node.quasis : []),
        ...(Array.isArray(node.expressions) ? node.expressions : []),
      ]);
    default:
      return [
        classTokens(
          staticStringValue(node) ?? templateElementRaw(node) ?? "",
        ).filter(
          (token) =>
            token.includes("opacity-") ||
            token.includes("outline-") ||
            INDICATOR.test(token),
        ),
      ];
  }
};

function combine(parts: unknown): string[][] {
  let paths: string[][] = [[]];
  if (Array.isArray(parts)) {
    for (const part of parts) {
      const choices = alternatives(part);
      if (choices.some((tokens) => tokens.length > 0)) {
        paths = paths.flatMap((path) =>
          choices.map((tokens) => [...path, ...tokens]),
        );
      }
    }
  }
  return paths;
}

const classes = (attribute: ESTree.JSXAttribute) =>
  alternatives(attributeExpression(attribute));

const isControl = (name: string) => FIELDS.has(name) || CONTROL.test(name);

const needsReveal = (node: ESTree.JSXOpeningElement, tokens: string[]) => {
  const hidden = tokens.find((token) =>
    /^(?:[\w-]+:)*opacity-0!?$/u.test(token),
  );
  if (
    !hidden ||
    !tokens.some((token) => HOVER.test(token)) ||
    attr(node, "onFocus")
  ) {
    return false;
  }
  const direct = isControl(jsxName(node.name) ?? "");
  if (
    tokens.some(
      (token) =>
        REVEAL.test(token) &&
        (!hidden.endsWith("!") || token.endsWith("!")) &&
        (direct || token.includes("focus-within")),
    )
  ) {
    return false;
  }
  return (
    direct ||
    (node.parent.type === "JSXElement" &&
      everyNode(node.parent.children).some(
        (child) =>
          child.type === "JSXOpeningElement" &&
          isControl(jsxName(child.name) ?? ""),
      ))
  );
};

const hasIndicator = (token: string) =>
  INDICATOR.test(token) && !/-(?:none|hidden|0|transparent)!?$/u.test(token);

const needsIndicator = (node: ESTree.JSXOpeningElement, tokens: string[]) => {
  if (
    !tokens.some((token) =>
      /(?:^|:)outline-(?:none|hidden|0)!?$/u.test(token),
    ) ||
    tokens.some(hasIndicator) ||
    attr(node, "onFocus")
  ) {
    return false;
  }
  const wrapper = node.parent.parent;
  if (wrapper?.type !== "JSXElement") {
    return true;
  }
  const outer = attr(wrapper.openingElement, "className");
  return (
    !outer ||
    !classes(outer).every((outerTokens) =>
      outerTokens.some(
        (token) => token.includes("focus-within:") && hasIndicator(token),
      ),
    )
  );
};

const rule = (
  message: string,
  violation: (
    element: ESTree.JSXOpeningElement,
  ) => ESTree.JSXAttribute | undefined,
) => ({
  meta: { type: "problem", messages: { inaccessible: message } } as const,
  createOnce(context: Context) {
    return {
      JSXOpeningElement(node: ESTree.JSXOpeningElement) {
        const attribute = violation(node);
        if (!attribute) {
          return;
        }
        const file = filenameForContext(context);
        const first = context.sourceCode.getLocFromIndex(
          attribute.range[0],
        ).line;
        const last = context.sourceCode.getLocFromIndex(
          attribute.range[1],
        ).line;
        for (let line = first; line <= last; line++) {
          if (guardEnforcesLine({ guard: RULE_NAME, file, line })) {
            context.report({ node: attribute, messageId: "inaccessible" });
            return;
          }
        }
      },
    };
  },
});

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    "reveal-on-focus": rule(
      "Reveal hover actions on keyboard focus too. Use focus-visible:opacity-100 on a control or focus-within:opacity-100 on its wrapper.",
      (node) => {
        const attribute = attr(node, "className");
        if (!attribute) {
          return undefined;
        }
        const hidden = attr(node, "aria-hidden");
        if (
          hidden &&
          (!hidden.value ||
            staticStringValue(attributeExpression(hidden)) === "true")
        ) {
          return undefined;
        }
        return classes(attribute).some((tokens) => needsReveal(node, tokens))
          ? attribute
          : undefined;
      },
    ),
    "visible-focus": rule(
      "Keep the native outline or supply a visible keyboard focus style.",
      (node) => {
        const attribute = attr(node, "className");
        if (!FIELDS.has(jsxName(node.name) ?? "")) {
          return undefined;
        }
        return attribute &&
          classes(attribute).some((tokens) => needsIndicator(node, tokens))
          ? attribute
          : undefined;
      },
    ),
    "aria-label-needs-role": rule(
      "A generic div or span cannot have an accessible name. Use semantic markup or provide the text to assistive technology.",
      (node) => {
        const name = jsxName(node.name);
        if (name !== "div" && name !== "span") {
          return undefined;
        }
        const role = attr(node, "role");
        if (
          role &&
          !NO_NAME.has(staticStringValue(attributeExpression(role)) ?? "")
        ) {
          return undefined;
        }
        return attr(node, "aria-label") ?? attr(node, "aria-labelledby");
      },
    ),
  },
});
