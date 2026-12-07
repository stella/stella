// Require tooltips for icon-only interactive controls.
//
// Accessible names (`aria-label`) are necessary for screen readers, but they do
// not help sighted users discover unfamiliar icon actions. Stella's UI pattern
// is to wrap icon-only actions in the shared Tooltip component, or to use a
// component-level `tooltip` prop when the primitive provides one.
//
// `aria-label` or `title` counts as the tooltip only where `Button` turns it
// into one: on a `Button` with a static icon size, or on a trigger rendered as
// one (the trigger hands its props to that Button). A text-size Button and an
// overlay trigger derive none, so their icon-only uses need `tooltip`.
//
// `tooltip-is-not-a-name`: tooltip content is not an accessible name. An
// icon-only control rendered by a `Tooltip` (the web wrapper, which takes
// `content` and `render`) or a `TooltipTrigger`, or sitting directly inside
// one, still needs its own `aria-label` or `aria-labelledby`. On an icon-size
// `Button` that label is also the tooltip, so the wrapper goes. The same holds
// for a component-level `tooltip` prop: an icon-only control that carries one
// and no name is reported too. On an icon-size `Button`, `aria-label` replaces
// it; `tooltip` stays only for extra content such as a shortcut, beside the
// `aria-label`.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import type { AstNode } from "./utils.ts";
import { filenameForContext, isAstNode } from "./utils.ts";

const INTERACTIVE_ELEMENTS = new Set([
  "AlertDialogClose",
  "AlertDialogTrigger",
  "Button",
  "DialogClose",
  "DialogTrigger",
  "MenuTrigger",
  "PopoverTrigger",
  "SheetClose",
  "SheetTrigger",
  "button",
]);

const TOOLTIP_ELEMENTS = new Set(["Tooltip", "TooltipRoot"]);
const TOOLTIP_ATTRS = new Set(["tooltip"]);
const AUTO_TOOLTIP_ATTRS = new Set(["aria-label", "title"]);
// `BUTTON_SIZE_CONTENT` in packages/ui/src/components/button.tsx types every
// icon size with this prefix and only those.
const ICON_SIZE_PREFIX = "icon";
const NATIVE_TOOLTIP_ATTRS = new Set(["title"]);
const NAME_ATTRS = new Set(["aria-label", "aria-labelledby"]);
// The web wrapper (`@/components/tooltip`) and the `@stll/ui/tooltip` trigger.
// Both merge their props into the `render` element and render their children
// inside it, so the trigger, its render element and that element's own render
// are one DOM control.
const TOOLTIP_TRIGGER_ELEMENTS = new Set(["Tooltip", "TooltipTrigger"]);

const getJsxName = (node: unknown): string | null => {
  if (!isAstNode(node)) {
    return null;
  }
  if (node.type === "JSXIdentifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "JSXMemberExpression") {
    return getJsxName(node.property);
  }
  if (node.type === "JSXNamespacedName") {
    return getJsxName(node.name);
  }
  return null;
};

const getElementName = (element: unknown): string | null => {
  if (!isAstNode(element) || element.type !== "JSXElement") {
    return null;
  }
  const openingElement = element.openingElement;
  if (!isAstNode(openingElement)) {
    return null;
  }
  return getJsxName(openingElement.name);
};

const getOpeningElement = (element: unknown): AstNode | null => {
  if (!isAstNode(element) || element.type !== "JSXElement") {
    return null;
  }
  return isAstNode(element.openingElement) ? element.openingElement : null;
};

const getAttributes = (openingElement: unknown): unknown[] => {
  if (!isAstNode(openingElement) || !Array.isArray(openingElement.attributes)) {
    return [];
  }
  return openingElement.attributes;
};

const getAttributeName = (attribute: unknown): string | null => {
  if (!isAstNode(attribute) || attribute.type !== "JSXAttribute") {
    return null;
  }
  return getJsxName(attribute.name);
};

const findAttribute = (openingElement: unknown, name: string): AstNode | null =>
  getAttributes(openingElement).find(
    (attribute): attribute is AstNode => getAttributeName(attribute) === name,
  ) ?? null;

const hasAttribute = (openingElement: unknown, names: ReadonlySet<string>) =>
  getAttributes(openingElement).some((attribute) => {
    const name = getAttributeName(attribute);
    return name !== null && names.has(name);
  });

const getStaticStringValue = (node: unknown): string | null => {
  if (!isAstNode(node)) {
    return null;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (
    node.type === "JSXExpressionContainer" &&
    isAstNode(node.expression) &&
    node.expression.type === "Literal" &&
    typeof node.expression.value === "string"
  ) {
    return node.expression.value;
  }
  return null;
};

const getClassName = (openingElement: unknown): string => {
  const className = findAttribute(openingElement, "className");
  return getStaticStringValue(className?.value) ?? "";
};

const isScreenReaderOnly = (element: unknown): boolean => {
  const openingElement = getOpeningElement(element);
  return getClassName(openingElement).split(/\s+/u).includes("sr-only");
};

const isLikelyIconExpression = (node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }

  if (node.type === "Identifier" && typeof node.name === "string") {
    return /(?:^|[a-z])(?:icon|mark)$/iu.test(node.name);
  }

  if (
    node.type !== "MemberExpression" &&
    node.type !== "OptionalMemberExpression"
  ) {
    return false;
  }

  const property = node.property;
  return (
    isAstNode(property) &&
    property.type === "Identifier" &&
    typeof property.name === "string" &&
    /(?:^|[a-z])(?:icon|mark)$/iu.test(property.name)
  );
};

const isIconElement = (node: unknown): boolean => {
  if (!isAstNode(node) || node.type !== "JSXElement") {
    return false;
  }
  const name = getElementName(node);
  if (name === null) {
    return false;
  }
  // `Loader` draws a spinner in every variant; its `label` is never visible.
  return (
    name === "svg" ||
    name === "DirectionalIcon" ||
    name === "Loader" ||
    name === "StellaMark" ||
    name.endsWith("Icon")
  );
};

// A child component that is not an icon (`CopyFeedback`, a badge, a chip) may
// render a label the rule cannot see, so it counts as visible text, unless it
// is visually hidden.
const isOpaqueComponent = (node: unknown): boolean => {
  const name = getElementName(node);
  return (
    name !== null &&
    /^\p{Lu}/u.test(name) &&
    !isIconElement(node) &&
    !isScreenReaderOnly(node)
  );
};

const hasVisibleText = (node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }

  if (node.type === "JSXText") {
    return typeof node.value === "string" && /\p{L}|\p{N}/u.test(node.value);
  }

  if (node.type === "Literal") {
    return typeof node.value === "string" && /\p{L}|\p{N}/u.test(node.value);
  }

  if (node.type === "CallExpression" || node.type === "TemplateLiteral") {
    return true;
  }

  if (node.type === "Identifier" || node.type === "MemberExpression") {
    return !isLikelyIconExpression(node);
  }

  if (node.type === "ConditionalExpression") {
    return hasVisibleText(node.consequent) || hasVisibleText(node.alternate);
  }

  if (node.type === "LogicalExpression") {
    return hasVisibleText(node.right);
  }

  if (node.type === "BinaryExpression") {
    return true;
  }

  if (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression"
  ) {
    return hasVisibleText(node.expression);
  }

  if (node.type === "JSXExpressionContainer") {
    return hasVisibleText(node.expression);
  }

  if (node.type !== "JSXElement" || isScreenReaderOnly(node)) {
    return false;
  }

  const children = Array.isArray(node.children) ? node.children : [];
  return children.some(
    (child) => isOpaqueComponent(child) || hasVisibleText(child),
  );
};

const hasIconChild = (node: unknown): boolean => {
  if (!isAstNode(node) || node.type !== "JSXElement") {
    return false;
  }
  const children = Array.isArray(node.children) ? node.children : [];
  return children.some((child) => {
    if (isIconElement(child)) {
      return true;
    }
    if (!isAstNode(child) || child.type !== "JSXExpressionContainer") {
      return false;
    }
    return isIconElement(child.expression);
  });
};

const isIconSizeButton = (node: unknown): boolean => {
  const openingElement = getOpeningElement(node);
  const name = getJsxName(openingElement?.name);
  if (name !== "Button" && name !== "button") {
    return false;
  }

  const size = findAttribute(openingElement, "size");
  const sizeValue = getStaticStringValue(size?.value);
  if (typeof sizeValue === "string" && sizeValue.startsWith(ICON_SIZE_PREFIX)) {
    return true;
  }

  return getClassName(openingElement)
    .split(/\s+/u)
    .some((className) => /^size-\d/u.test(className));
};

const getRenderElement = (openingElement: unknown): unknown => {
  const render = findAttribute(openingElement, "render");
  if (!isAstNode(render)) {
    return null;
  }
  const value = render.value;
  if (!isAstNode(value)) {
    return null;
  }
  if (value.type === "JSXExpressionContainer") {
    return value.expression;
  }
  return value;
};

// A `size` the rule cannot read statically is not an icon size: fail closed.
const isStaticIconSizeButton = (openingElement: unknown): boolean => {
  if (
    getJsxName(isAstNode(openingElement) ? openingElement.name : null) !==
    "Button"
  ) {
    return false;
  }
  const sizeValue = getStaticStringValue(
    findAttribute(openingElement, "size")?.value,
  );
  return sizeValue?.startsWith(ICON_SIZE_PREFIX) === true;
};

const hasImplicitTooltip = (
  openingElement: unknown,
  renderOpeningElement: unknown,
): boolean => {
  if (isStaticIconSizeButton(openingElement)) {
    return hasAttribute(openingElement, AUTO_TOOLTIP_ATTRS);
  }
  return (
    isStaticIconSizeButton(renderOpeningElement) &&
    (hasAttribute(openingElement, AUTO_TOOLTIP_ATTRS) ||
      hasAttribute(renderOpeningElement, AUTO_TOOLTIP_ATTRS))
  );
};

const hasTooltip = (node: unknown): boolean => {
  let current = isAstNode(node) ? node : null;
  while (isAstNode(current)) {
    if (current.type === "JSXElement") {
      const openingElement = getOpeningElement(current);
      const name = getJsxName(openingElement?.name);
      if (name !== null && TOOLTIP_ELEMENTS.has(name)) {
        return true;
      }
      if (hasAttribute(openingElement, TOOLTIP_ATTRS)) {
        return true;
      }
      if (
        name === "button" &&
        hasAttribute(openingElement, NATIVE_TOOLTIP_ATTRS)
      ) {
        return true;
      }
      const renderElement = getRenderElement(openingElement);
      const renderOpeningElement = getOpeningElement(renderElement);
      if (hasAttribute(renderOpeningElement, TOOLTIP_ATTRS)) {
        return true;
      }
      if (hasImplicitTooltip(openingElement, renderOpeningElement)) {
        return true;
      }
      const renderElementName = getJsxName(renderOpeningElement?.name);
      if (
        renderElementName === "button" &&
        hasAttribute(renderOpeningElement, NATIVE_TOOLTIP_ATTRS)
      ) {
        return true;
      }
    }
    current = isAstNode(current.parent) ? current.parent : null;
  }
  return false;
};

const isIconOnlyInteractive = (node: unknown): boolean => {
  const name = getElementName(node);
  if (name === null || !INTERACTIVE_ELEMENTS.has(name)) {
    return false;
  }
  if (hasVisibleText(node)) {
    return false;
  }

  const openingElement = getOpeningElement(node);
  const renderElement = getRenderElement(openingElement);
  if (isIconSizeButton(renderElement)) {
    return true;
  }

  if (isIconSizeButton(node)) {
    return hasIconChild(node);
  }

  return hasIconChild(node);
};

const getChildren = (node: unknown): unknown[] =>
  isAstNode(node) && Array.isArray(node.children) ? node.children : [];

// `{...props}` may carry a name the rule cannot see.
const hasSpread = (openingElement: unknown): boolean =>
  getAttributes(openingElement).some(
    (attribute) =>
      isAstNode(attribute) && attribute.type === "JSXSpreadAttribute",
  );

// Visually hidden text names the control as well as visible text does.
const hasScreenReaderText = (node: unknown): boolean =>
  getChildren(node).some((child) => {
    if (!isAstNode(child) || child.type !== "JSXElement") {
      return false;
    }
    if (isScreenReaderOnly(child)) {
      return getChildren(child).some(
        (text) => isOpaqueComponent(text) || hasVisibleText(text),
      );
    }
    return hasScreenReaderText(child);
  });

const isNamed = (element: unknown): boolean => {
  const openingElement = getOpeningElement(element);
  return (
    hasAttribute(openingElement, NAME_ATTRS) ||
    hasSpread(openingElement) ||
    hasVisibleText(element) ||
    hasScreenReaderText(element)
  );
};

const isInteractiveElement = (element: unknown): boolean => {
  const name = getElementName(element);
  return name !== null && INTERACTIVE_ELEMENTS.has(name);
};

const isTooltipTrigger = (node: unknown): boolean => {
  const name = getElementName(node);
  return name !== null && TOOLTIP_TRIGGER_ELEMENTS.has(name);
};

// The elements an element renders as: its `render` element and that
// element's own `render`.
const renderedElements = (node: unknown): AstNode[] => {
  const render = getRenderElement(getOpeningElement(node));
  const renderOfRender = getRenderElement(getOpeningElement(render));
  return [render, renderOfRender].filter(
    (element): element is AstNode =>
      isAstNode(element) && element.type === "JSXElement",
  );
};

// A `TooltipTrigger` without `render` is a native button.
const isUnnamedIconTrigger = (node: unknown): boolean => {
  if (hasVisibleText(node)) {
    return false;
  }
  const rendered = renderedElements(node);
  const interactive =
    rendered.some(isInteractiveElement) ||
    (getElementName(node) === "TooltipTrigger" && rendered.length === 0);
  if (!interactive) {
    return false;
  }
  const iconOnly =
    hasIconChild(node) ||
    rendered.some(
      (element) => isIconSizeButton(element) || hasIconChild(element),
    );
  return iconOnly && ![node, ...rendered].some(isNamed);
};

// A control written as the trigger's child rather than as its `render`.
const isUnnamedIconChild = (node: unknown): boolean =>
  isAstNode(node) &&
  isTooltipTrigger(node.parent) &&
  isIconOnlyInteractive(node) &&
  ![node, ...renderedElements(node)].some(isNamed);

// The element whose `render` this one is, when that element is a control or a
// tooltip trigger: that outer element owns the report for the whole control.
const isRenderOfControl = (node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }
  const container = node.parent;
  const attribute =
    isAstNode(container) && container.type === "JSXExpressionContainer"
      ? container.parent
      : container;
  if (
    !isAstNode(attribute) ||
    attribute.type !== "JSXAttribute" ||
    getAttributeName(attribute) !== "render"
  ) {
    return false;
  }
  const openingElement = attribute.parent;
  const owner = isAstNode(openingElement) ? openingElement.parent : null;
  return isInteractiveElement(owner) || isTooltipTrigger(owner);
};

// `Button`'s `icon` prop draws a glyph with no label of its own.
const hasIconProp = (node: unknown): boolean => {
  const value = findAttribute(getOpeningElement(node), "icon")?.value;
  return isIconElement(
    isAstNode(value) && value.type === "JSXExpressionContainer"
      ? value.expression
      : value,
  );
};

// A `tooltip` prop on the control (or on the element it renders as) names
// nothing. An icon size shows no text, so it is icon-only unless it has
// visible children, whatever glyph it draws.
const isTooltipPropOnlyName = (node: unknown): boolean => {
  if (!isInteractiveElement(node) || isRenderOfControl(node)) {
    return false;
  }
  const rendered = renderedElements(node);
  const elements = [node, ...rendered];
  if (
    !elements.some((element) =>
      hasAttribute(getOpeningElement(element), TOOLTIP_ATTRS),
    )
  ) {
    return false;
  }
  const iconOnly =
    isIconOnlyInteractive(node) ||
    (!hasVisibleText(node) &&
      elements.some(
        (element) => isIconSizeButton(element) || hasIconProp(element),
      ));
  return iconOnly && !elements.some(isNamed);
};

// One report per control: the wrapper shape first, then the prop shape.
const tooltipNameMessage = (
  node: unknown,
): "tooltipOnlyName" | "tooltipPropOnlyName" | null => {
  const wrapperOnly = isTooltipTrigger(node)
    ? isUnnamedIconTrigger(node)
    : isUnnamedIconChild(node);
  if (wrapperOnly) {
    return "tooltipOnlyName";
  }
  return isTooltipPropOnlyName(node) ? "tooltipPropOnlyName" : null;
};

export default eslintCompatPlugin({
  meta: { name: "icon-button-requires-tooltip" },
  rules: {
    "icon-button-requires-tooltip": {
      meta: {
        type: "problem",
        messages: {
          missingTooltip:
            "Icon-only {{tag}} needs a tooltip. Wrap it in <Tooltip> with content, or use a component-level tooltip prop.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return filenameForContext(context).endsWith(".tsx");
          },
          JSXElement(node) {
            if (!isIconOnlyInteractive(node) || hasTooltip(node)) {
              return;
            }

            context.report({
              node,
              messageId: "missingTooltip",
              data: { tag: getElementName(node) ?? "control" },
            });
          },
        };
      },
    },
    "tooltip-is-not-a-name": {
      meta: {
        type: "problem",
        messages: {
          tooltipOnlyName:
            "Tooltip content is not an accessible name: put aria-label on this icon-only control. On an icon-size Button the label is also its tooltip, so drop the Tooltip (extra content such as a shortcut goes in the Button's tooltip prop); otherwise keep the Tooltip and add aria-label.",
          tooltipPropOnlyName:
            "A tooltip prop is not an accessible name: put aria-label on this icon-only control. On an icon-size Button use aria-label in place of tooltip, since the label becomes the tooltip; keep tooltip only for extra content such as a shortcut, alongside aria-label. Elsewhere add aria-label next to tooltip.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return filenameForContext(context).endsWith(".tsx");
          },
          JSXElement(node) {
            const messageId = tooltipNameMessage(node);
            // Scope comes from scripts/guard-rollouts/tooltip-is-not-a-name.json.
            if (
              messageId !== null &&
              guardEnforcesLine({
                guard: "tooltip-is-not-a-name",
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(node.range[0]).line,
              })
            ) {
              context.report({ node, messageId });
            }
          },
        };
      },
    },
  },
});
