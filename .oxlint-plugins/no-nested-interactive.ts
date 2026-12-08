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
  "MenuLinkItem",
  "MenuRadioItem",
  "Radio",
  "SidebarMenuButton",
  "Switch",
  "Textarea",
  "Toggle",
]);

/**
 * A component named `…Button` or `…Link` is taken for the control it is named
 * after, inside a control and around one: a wrapper that renders its button
 * beside its children, not around them, is named for what it is instead.
 */
const CONTROL_COMPONENT_SUFFIX = /^[A-Z]\w*(?:Button|Link)$/u;

/**
 * Modules whose exports are never controls, whatever their names, each with
 * the reason. A name taken from one of them is not read for its suffix.
 */
const NON_CONTROL_MODULES: ReadonlyMap<string, string> = new Map([
  [
    "lucide-react",
    "icons: an svg picture, so `ExternalLink` draws a link and is none",
  ],
  ["@stll/ui/icons", "the icon set re-exported from lucide-react"],
]);

/** The local names this file imports from a `NON_CONTROL_MODULES` module. */
const nonControlNames = new Set<string>();

/**
 * A primitive's `…Trigger` renders a button (or a link) unless its `render`
 * hands it another element. A context menu's trigger is the region the menu
 * opens over, not a control.
 */
const TRIGGER_COMPONENT = /^[A-Z]\w*Trigger$/u;
const NON_CONTROL_TRIGGERS = new Set(["ContextMenuTrigger"]);
/** Hover triggers: their default element is a control, a `render` element
 *  that is none (a span around text) makes them none. */
const RENDER_DECIDES_TRIGGERS = new Set([
  "PreviewCardTrigger",
  "TooltipTrigger",
]);

/** Props whose handler makes an element with an unseen spread a control. */
const ACTIVATION_HANDLERS = new Set(["onClick", "onKeyDown", "onKeyUp"]);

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

/** The JSX elements an expression can evaluate to: every branch of a
 *  conditional, the right side of `&&`, both sides of `??` and `||`, and
 *  what a function returns from its body (a `render` function). */
const jsxElementsOf = (expression: unknown): AstNode[] => {
  if (!isAstNode(expression)) {
    return [];
  }
  if (
    expression.type === "ArrowFunctionExpression" ||
    expression.type === "FunctionExpression"
  ) {
    const { body } = expression;
    if (!isAstNode(body) || body.type !== "BlockStatement") {
      return jsxElementsOf(body);
    }
    return Array.isArray(body.body)
      ? body.body.flatMap((statement: unknown) =>
          isAstNode(statement) && statement.type === "ReturnStatement"
            ? jsxElementsOf(statement.argument)
            : [],
        )
      : [];
  }
  if (expression.type === "JSXExpressionContainer") {
    return jsxElementsOf(expression.expression);
  }
  if (
    expression.type === "JSXElement" &&
    isAstNode(expression.openingElement)
  ) {
    return [expression.openingElement];
  }
  if (expression.type === "ConditionalExpression") {
    return [
      ...jsxElementsOf(expression.consequent),
      ...jsxElementsOf(expression.alternate),
    ];
  }
  if (expression.type === "LogicalExpression") {
    return expression.operator === "&&"
      ? jsxElementsOf(expression.right)
      : [...jsxElementsOf(expression.left), ...jsxElementsOf(expression.right)];
  }
  if (expression.type === "ParenthesizedExpression") {
    return jsxElementsOf(expression.expression);
  }
  return [];
};

const hasFlag = (opening: AstNode, flag: string): boolean => {
  const value = attributeValue(opening, flag);
  return (
    value === null ||
    (value !== undefined && literalValuesOf(value).includes(true))
  );
};

/** The JSX elements an owner merges into: its `render` element or what its
 *  `render` function returns, and each branch of an `asChild` owner's child.
 *  The same shapes `isOwnersControl` exempts as the owner's own control. */
const renderedElements = (opening: AstNode): AstNode[] => {
  const value = attributeValue(opening, "render");
  const rendered = jsxElementsOf(value);
  const element = opening.parent;
  if (
    !hasFlag(opening, "asChild") ||
    !isAstNode(element) ||
    !Array.isArray(element.children)
  ) {
    return rendered;
  }
  return [
    ...rendered,
    ...element.children.flatMap((child: unknown) => jsxElementsOf(child)),
  ];
};

const hasSpread = (opening: AstNode): boolean =>
  Array.isArray(opening.attributes) &&
  opening.attributes.some(
    (attribute: unknown) =>
      isAstNode(attribute) && attribute.type === "JSXSpreadAttribute",
  );

const hasActivationHandler = (opening: AstNode): boolean =>
  [...ACTIVATION_HANDLERS].some(
    (handler) => attributeValue(opening, handler) !== undefined,
  );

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
  if (name === null || nonControlNames.has(name)) {
    return null;
  }
  // A control keeps its role whatever element it renders.
  if (
    CONTROL_ELEMENTS.has(name) ||
    CONTROL_COMPONENTS.has(name) ||
    CONTROL_COMPONENT_SUFFIX.test(name) ||
    (TRIGGER_COMPONENT.test(name) &&
      !NON_CONTROL_TRIGGERS.has(name) &&
      !RENDER_DECIDES_TRIGGERS.has(name)) ||
    hasControlRole(opening)
  ) {
    return name;
  }
  // Any other owner is the element it renders: a control when any branch
  // of its `render` or `asChild` child is one, and a hover trigger with
  // neither is its default button or link.
  const rendered = renderedElements(opening);
  if (rendered.length === 0) {
    return RENDER_DECIDES_TRIGGERS.has(name) ? name : null;
  }
  return rendered.some((element) => controlName(element) !== null)
    ? name
    : null;
};

/** Whether an element inside a control would be a second target. An element
 *  whose role the rule cannot see (a spread) is one when it handles a press. */
const isNestedTarget = (opening: AstNode): boolean => {
  const name = jsxName(opening.name);
  return (
    controlName(opening) !== null ||
    (name !== null && FIELD_ELEMENTS.has(name)) ||
    isFocusable(opening) ||
    (hasSpread(opening) &&
      attributeValue(opening, "role") === undefined &&
      hasActivationHandler(opening))
  );
};

/** Nodes an element passes through and stays its parent's one element: the
 *  branches `jsxElementsOf` reads, and what a `render` function returns. A
 *  map callback in the children is not one: its call is no branch. */
const isElementBranch = (node: AstNode, from: AstNode): boolean => {
  switch (node.type) {
    case "ParenthesizedExpression":
    case "LogicalExpression":
    case "JSXExpressionContainer":
    case "ReturnStatement":
    case "BlockStatement":
      return true;
    case "ConditionalExpression":
      return node.test !== from;
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return node.body === from;
    default:
      return false;
  }
};

/**
 * Whether `element` is its owner's own control: a branch of the owner's
 * `render` element, or of the one child of an `asChild` owner. The owner is
 * reported for both; content inside that element stays checked against it.
 */
const isOwnersControl = (element: AstNode): boolean => {
  let from: AstNode = element;
  let current: unknown = element.parent;
  while (isAstNode(current) && isElementBranch(current, from)) {
    from = current;
    current = current.parent;
  }
  if (!isAstNode(current)) {
    return false;
  }
  if (current.type === "JSXAttribute") {
    return jsxName(current.name) === "render";
  }
  return (
    current.type === "JSXElement" &&
    isAstNode(current.openingElement) &&
    hasFlag(current.openingElement, "asChild")
  );
};

/**
 * The nearest control whose content holds `element`, which is not its owner's
 * own control. Content is the children, reached through any expression (a map
 * callback, a ternary); an attribute is not content, except `render`, whose
 * element IS its owner, so the owner holds everything inside that element.
 * An `asChild` owner likewise holds everything inside its merged child.
 */
const enclosingControl = (element: AstNode): AstNode | null => {
  let current: unknown = element.parent;
  while (isAstNode(current)) {
    if (current.type === "JSXAttribute") {
      if (jsxName(current.name) !== "render") {
        return null;
      }
      // JSXAttribute -> JSXOpeningElement -> JSXElement (the owner).
      const owner = isAstNode(current.parent) ? current.parent.parent : null;
      if (!isAstNode(owner) || !isAstNode(owner.openingElement)) {
        return null;
      }
      if (controlName(owner.openingElement) !== null) {
        return owner.openingElement;
      }
      current = owner.parent;
      continue;
    }
    if (
      current.type === "JSXElement" &&
      isAstNode(current.openingElement) &&
      controlName(current.openingElement) !== null
    ) {
      return current.openingElement;
    }
    current = current.parent;
  }
  return null;
};

/** Every role a value can take, or null when a branch is not a literal. */
const staticRoles = (value: unknown): unknown[] | null => {
  if (!isAstNode(value)) {
    return null;
  }
  if (value.type === "JSXExpressionContainer") {
    return staticRoles(value.expression);
  }
  if (value.type === "ConditionalExpression") {
    const consequent = staticRoles(value.consequent);
    const alternate = staticRoles(value.alternate);
    return consequent === null || alternate === null
      ? null
      : [...consequent, ...alternate];
  }
  const literal = literalValuesOf(value);
  return literal.length === 0 ? null : literal;
};

/** Whether every role the element can take is `treeitem`. */
const isTreeItem = (opening: AstNode): boolean => {
  const roles = staticRoles(attributeValue(opening, "role"));
  return roles !== null && roles.every((role) => role === "treeitem");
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
          before() {
            nonControlNames.clear();
          },
          ImportDeclaration(declaration) {
            if (
              !isAstNode(declaration) ||
              !isAstNode(declaration.source) ||
              typeof declaration.source.value !== "string" ||
              !NON_CONTROL_MODULES.has(declaration.source.value) ||
              !Array.isArray(declaration.specifiers)
            ) {
              return;
            }
            for (const specifier of declaration.specifiers) {
              if (
                isAstNode(specifier) &&
                isAstNode(specifier.local) &&
                typeof specifier.local.name === "string"
              ) {
                nonControlNames.add(specifier.local.name);
              }
            }
          },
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
            // A tree item owns the group of tree items under it.
            if (isTreeItem(outer) && isTreeItem(opening)) {
              return;
            }
            context.report({
              node: opening,
              messageId: "nested",
              data: {
                inner: jsxName(opening.name) ?? "element",
                outer: controlName(outer) ?? "element",
              },
            });
          },
        };
      },
    },
  },
});
