import { type Context, eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  classTokens,
  everyNode,
  filenameForContext,
  jsxName,
  staticStringValue,
  templateElementRaw,
} from "./utils.ts";

const OWNER = "ui-accessibility";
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

const classes = (attribute: ESTree.JSXAttribute) => {
  const value = attribute.value;
  if (value?.type !== "JSXExpressionContainer") {
    return classTokens(staticStringValue(value) ?? "");
  }
  return everyNode(value.expression).flatMap((node) =>
    classTokens(staticStringValue(node) ?? templateElementRaw(node) ?? ""),
  );
};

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
    !classes(outer).some(
      (token) => token.includes("focus-within:") && hasIndicator(token),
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
        if (
          attribute &&
          guardEnforcesLine({
            guard: OWNER,
            file: filenameForContext(context),
            line: context.sourceCode.getLocFromIndex(attribute.range[0]).line,
          })
        ) {
          context.report({ node: attribute, messageId: "inaccessible" });
        }
      },
    };
  },
});

export default eslintCompatPlugin({
  meta: { name: OWNER },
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
          (!hidden.value || staticStringValue(hidden.value) === "true")
        ) {
          return undefined;
        }
        return needsReveal(node, classes(attribute)) ? attribute : undefined;
      },
    ),
    "visible-focus": rule(
      "Keep the native outline or supply a visible keyboard focus style.",
      (node) => {
        const attribute = attr(node, "className");
        if (!FIELDS.has(jsxName(node.name) ?? "")) {
          return undefined;
        }
        return attribute && needsIndicator(node, classes(attribute))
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
        if (role && !NO_NAME.has(staticStringValue(role.value) ?? "")) {
          return undefined;
        }
        return attr(node, "aria-label") ?? attr(node, "aria-labelledby");
      },
    ),
  },
});
