// A control never contains another control.
//
// A `<button>` (or `role="button"`, a link, a menu item, a tab...) is one
// target: assistive technology reads its subtree as a single name and drops
// the roles inside it, and one press reaches both the inner and the outer
// handler. Nested controls are also invalid HTML (`<a>` and `<button>` admit no
// interactive content), so browsers may re-parent them. The fix is always
// layout, never `stopPropagation`: render the two controls as siblings.
//
// Flagged, the inner element reported:
//   <Button onClick={toggle}><span role="link" tabIndex={0}>Name</span></Button>
//   <div role="button" tabIndex={0}>{actions}<Button>Edit</Button></div>
//   <a href="/x"><Button>Open</Button></a>
//   <Button>{items.map((i) => <Link to={i.to} />)}</Button>
//   <TooltipTrigger render={<Button />}><a href="/x" /></TooltipTrigger>
// Allowed:
//   <Button render={<Link to="/x" />}>Open</Button>   (render IS the control)
//   <Button><Icon /> Save</Button>
//   <div className="flex"><Button /><Link to="/x" /></div>
//   <Button onClick={() => open(<a />)} />            (an attribute, not content)
//
// Static: what a component renders inside its own definition is out of reach,
// so the rule reads the controls the JSX names and the roles it sets.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { type AstNode, isAstNode, jsxName } from "./utils.ts";

/** Intrinsic elements that are a control, and so may contain none. */
const CONTROL_ELEMENTS = new Set(["a", "button", "summary"]);

/** Intrinsic form fields: a control inside one is reported, never the field. */
const FIELD_ELEMENTS = new Set(["input", "select", "textarea"]);

/** Design-system and router components that render one control. */
const CONTROL_COMPONENTS = new Set([
  "Button",
  "Checkbox",
  "Input",
  "Link",
  "MenuCheckboxItem",
  "MenuItem",
  "MenuRadioItem",
  "Radio",
  "SidebarMenuButton",
  "Switch",
  "Textarea",
  "Toggle",
]);

/**
 * Inside a control, a component named `…Button` or `…Link` is taken for the
 * control it is named after. Only inside: as the outer element the name is
 * not enough, since a wrapper may be named for the button it renders beside
 * its children.
 */
const CONTROL_COMPONENT_SUFFIX = /^[A-Z]\w*(?:Button|Link)$/u;

/** ARIA widget roles: an element taking one is a control. */
const CONTROL_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

/** The string literals an attribute value can take, both ternary branches. */
const literalValuesOf = (value: unknown): unknown[] => {
  if (!isAstNode(value)) {
    return [];
  }
  if (value.type === "Literal") {
    return [value.value];
  }
  if (value.type === "JSXExpressionContainer") {
    return literalValuesOf(value.expression);
  }
  if (value.type === "ConditionalExpression") {
    return [
      ...literalValuesOf(value.consequent),
      ...literalValuesOf(value.alternate),
    ];
  }
  if (
    value.type === "UnaryExpression" &&
    value.operator === "-" &&
    isAstNode(value.argument) &&
    value.argument.type === "Literal" &&
    typeof value.argument.value === "number"
  ) {
    return [-value.argument.value];
  }
  if (
    value.type === "TemplateLiteral" &&
    Array.isArray(value.expressions) &&
    value.expressions.length === 0 &&
    Array.isArray(value.quasis)
  ) {
    const [quasi]: unknown[] = value.quasis;
    return isAstNode(quasi) &&
      typeof quasi.value === "object" &&
      quasi.value !== null &&
      "cooked" in quasi.value
      ? [quasi.value.cooked]
      : [];
  }
  return [];
};

const attributeValue = (opening: AstNode, wanted: string): unknown => {
  if (!Array.isArray(opening.attributes)) {
    return undefined;
  }
  for (const attribute of opening.attributes as unknown[]) {
    if (
      isAstNode(attribute) &&
      attribute.type === "JSXAttribute" &&
      jsxName(attribute.name) === wanted
    ) {
      return attribute.value ?? null;
    }
  }
  return undefined;
};

/** The JSX element a `render` prop hands its owner, when it is one. */
const renderedElement = (opening: AstNode): AstNode | null => {
  const value = attributeValue(opening, "render");
  if (!isAstNode(value) || value.type !== "JSXExpressionContainer") {
    return null;
  }
  const expression = value.expression;
  return isAstNode(expression) &&
    expression.type === "JSXElement" &&
    isAstNode(expression.openingElement)
    ? expression.openingElement
    : null;
};

const hasControlRole = (opening: AstNode): boolean =>
  literalValuesOf(attributeValue(opening, "role")).some(
    (role) => typeof role === "string" && CONTROL_ROLES.has(role),
  );

const isFocusable = (opening: AstNode): boolean =>
  literalValuesOf(attributeValue(opening, "tabIndex")).some((value) => {
    const index = typeof value === "string" ? Number(value) : value;
    return typeof index === "number" && Number.isInteger(index) && index >= 0;
  });

/** The name a control is reported by, or null when the element is none. */
const controlName = (opening: AstNode): string | null => {
  const name = jsxName(opening.name);
  if (name === null) {
    return null;
  }
  if (
    CONTROL_ELEMENTS.has(name) ||
    CONTROL_COMPONENTS.has(name) ||
    hasControlRole(opening)
  ) {
    return name;
  }
  const rendered = renderedElement(opening);
  return rendered !== null && controlName(rendered) !== null ? name : null;
};

/** Whether an element inside a control would be a second target. */
const isNestedTarget = (opening: AstNode): boolean => {
  const name = jsxName(opening.name);
  return (
    controlName(opening) !== null ||
    (name !== null &&
      (FIELD_ELEMENTS.has(name) || CONTROL_COMPONENT_SUFFIX.test(name))) ||
    isFocusable(opening)
  );
};

const hasFlag = (opening: AstNode, flag: string): boolean => {
  const value = attributeValue(opening, flag);
  return (
    value === null ||
    (value !== undefined && literalValuesOf(value).includes(true))
  );
};

/**
 * The nearest control whose content holds `element`. Content is the children,
 * reached through any expression (a map callback, a ternary); an attribute is
 * not content, except `render`, whose element IS its owner, so the search
 * continues above the owner. The one child of an `asChild` owner is that
 * owner too.
 */
const enclosingControl = (element: AstNode): string | null => {
  let current: unknown = element.parent;
  let child: unknown = element;
  while (isAstNode(current)) {
    if (current.type === "JSXAttribute") {
      if (jsxName(current.name) !== "render") {
        return null;
      }
      // JSXAttribute -> JSXOpeningElement -> JSXElement (the owner).
      const owner = isAstNode(current.parent) ? current.parent.parent : null;
      child = owner;
      current = isAstNode(owner) ? owner.parent : null;
      continue;
    }
    if (current.type === "JSXElement" && isAstNode(current.openingElement)) {
      const mergesWithChild =
        isAstNode(child) &&
        child.type === "JSXElement" &&
        hasFlag(current.openingElement, "asChild");
      const name = mergesWithChild ? null : controlName(current.openingElement);
      if (name !== null) {
        return name;
      }
    }
    child = current;
    current = current.parent;
  }
  return null;
};

/**
 * Whether `element` is its owner's own control (the owner's `render` element,
 * or the one child of an `asChild` owner): the owner is reported for both.
 */
const isOwnersControl = (element: AstNode): boolean => {
  const container = element.parent;
  if (
    isAstNode(container) &&
    container.type === "JSXExpressionContainer" &&
    isAstNode(container.parent) &&
    container.parent.type === "JSXAttribute"
  ) {
    return jsxName(container.parent.name) === "render";
  }
  return (
    isAstNode(container) &&
    container.type === "JSXElement" &&
    isAstNode(container.openingElement) &&
    hasFlag(container.openingElement, "asChild")
  );
};

export default eslintCompatPlugin({
  meta: { name: "no-nested-interactive" },
  rules: {
    "no-nested-interactive": {
      meta: {
        type: "problem",
        messages: {
          nested:
            "`<{{inner}}>` is a control inside the control `<{{outer}}>`. A " +
            "control cannot contain another: assistive technology hears one " +
            "target and one press reaches both. Render them as siblings (a " +
            "toggle Button beside a Link), not one inside the other.",
        },
      },
      createOnce(context) {
        return {
          JSXOpeningElement(opening) {
            if (!isAstNode(opening) || !isNestedTarget(opening)) {
              return;
            }
            const element = opening.parent;
            if (!isAstNode(element) || isOwnersControl(element)) {
              return;
            }
            const outer = enclosingControl(element);
            if (outer === null) {
              return;
            }
            context.report({
              node: opening,
              messageId: "nested",
              data: { inner: jsxName(opening.name) ?? "element", outer },
            });
          },
        };
      },
    },
  },
});
