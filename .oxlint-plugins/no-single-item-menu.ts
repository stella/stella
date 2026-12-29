// A menu that can only ever offer one item makes a person open a list to find
// the one thing in it. The action belongs on the page as a button.
//
// Flagged:
//   <Menu><MenuTrigger>…</MenuTrigger><MenuPopup><MenuItem /></MenuPopup></Menu>
//   <MenuPopup>{canDelete && <MenuItem />}</MenuPopup>
// Allowed:
//   <Button onClick={remove}>Remove</Button>
//   a popup with a second item, even a conditional one
//   the `menu` of a `SplitButton`, whose primary button is the other choice
//
// Items the markup does not show (a `.map()`, a component of ours, a helper
// call) leave the count open, so such a popup is not reported. Neither is a
// menu without a trigger beside its popup: a right-click menu has no button to
// become.

import type { Plugin } from "@oxlint/plugins";

import {
  elementName,
  everyNode,
  isAstNode,
  jsxName,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-single-item-menu";

const POPUPS = new Set([
  "MenuPopup",
  "DropdownMenuContent",
  "MenuSubPopup",
  "DropdownMenuSubContent",
]);
const MENUS = new Set(["Menu", "DropdownMenu", "MenuSub", "DropdownMenuSub"]);
const TRIGGERS = new Set([
  "MenuTrigger",
  "DropdownMenuTrigger",
  "MenuSubTrigger",
  "DropdownMenuSubTrigger",
]);
const ITEMS = new Set([
  "MenuItem",
  "DropdownMenuItem",
  "MenuLinkItem",
  "DropdownMenuLinkItem",
  "MenuCheckboxItem",
  "DropdownMenuCheckboxItem",
  "MenuRadioItem",
  "DropdownMenuRadioItem",
  "MenuSub",
  "DropdownMenuSub",
]);
const GROUPS = new Set([
  "MenuGroup",
  "DropdownMenuGroup",
  "MenuRadioGroup",
  "DropdownMenuRadioGroup",
  "Fragment",
]);
const NOT_ITEMS = new Set([
  "MenuGroupLabel",
  "DropdownMenuLabel",
  "MenuSeparator",
  "DropdownMenuSeparator",
]);

const isIntrinsic = (name: string): boolean => /^[a-z]/u.test(name);

const sumOfChildren = (children: unknown): number | null => {
  if (!Array.isArray(children)) {
    return null;
  }
  let sum = 0;
  for (const child of children) {
    const count = mostItems(child);
    if (count === null) {
      return null;
    }
    sum += count;
  }
  return sum;
};

/** The most items `node` can render at once; null when the markup leaves it
 *  open. */
const mostItems = (node: unknown): number | null => {
  const value = unwrapExpression(node);
  if (value === null) {
    return null;
  }
  switch (value.type) {
    case "JSXText":
    case "JSXEmptyExpression":
    case "Literal":
      return 0;
    case "JSXExpressionContainer":
      return mostItems(value.expression);
    case "JSXFragment":
      return sumOfChildren(value.children);
    case "JSXElement": {
      const name = elementName(value);
      if (name === null) {
        return null;
      }
      if (ITEMS.has(name)) {
        return 1;
      }
      if (NOT_ITEMS.has(name)) {
        return 0;
      }
      return GROUPS.has(name) || isIntrinsic(name)
        ? sumOfChildren(value.children)
        : null;
    }
    case "LogicalExpression":
      return value.operator === "&&" ? mostItems(value.right) : null;
    case "ConditionalExpression": {
      const consequent = mostItems(value.consequent);
      const alternate = mostItems(value.alternate);
      return consequent === null || alternate === null
        ? null
        : Math.max(consequent, alternate);
    }
    default:
      return null;
  }
};

/** Whether the popup opens from a trigger written beside it. A popup handed to
 *  a component as a prop (`SplitButton`'s `menu`) belongs to that component. */
const hasOwnTrigger = (popup: unknown): boolean => {
  let cursor = isAstNode(popup) ? popup.parent : null;
  while (isAstNode(cursor)) {
    if (cursor.type === "JSXAttribute") {
      return false;
    }
    if (cursor.type === "JSXElement" && MENUS.has(elementName(cursor) ?? "")) {
      return everyNode(cursor.children).some(
        (node) =>
          node.type === "JSXOpeningElement" &&
          TRIGGERS.has(jsxName(node.name) ?? ""),
      );
    }
    cursor = cursor.parent;
  }
  return false;
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          showTheAction:
            "This menu can only offer one item, so opening it is a wasted press. Show the action itself as a `Button` (an icon size with an `aria-label` where room is short), and keep any confirmation it asks for.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          JSXElement(node) {
            if (
              POPUPS.has(elementName(node) ?? "") &&
              sumOfChildren(node.children) === 1 &&
              hasOwnTrigger(node)
            ) {
              context.report({
                node: node.openingElement,
                messageId: "showTheAction",
              });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
