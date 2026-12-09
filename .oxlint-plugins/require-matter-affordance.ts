// Require every matter (workspace) link to declare its affordance.
//
// A matter is shown in two structurally different ways:
//   1. A browsable listing item (sidebar, matters grid/table, chat
//      landing) — these MUST carry the shared right-click menu so every
//      surface offers the same rename/pin/copy/delete actions.
//   2. An inline reference (breadcrumbs, side panels, task rows,
//      contact-scoped lists) — navigation only, intentionally no menu.
//
// A raw `<Link to="/workspaces/$workspaceId">` (or any element passing
// that `to`) hides which one it is, so a new listing can silently ship
// without the menu. This rule forbids the raw form and forces a choice:
//   - listing  → wrap the trigger in `<MatterContextMenu>` (or wire it
//                with `useMatterContextMenu`, e.g. a table `<TableRow>`).
//   - matter link → use `<MatterRef matter={...} />` for the tile and name.
//     A listing can keep a custom link only in the existing listing owner.
//
// Scope: JSX links only. Imperative `navigate({ to: ... })`, `redirect()`,
// and `<Navigate>` are route control flow, not user-facing affordances,
// and are intentionally not covered.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { isAstNode, isFileIn, jsxName, staticStringValue } from "./utils.ts";

const MATTER_ROUTE = "/workspaces/$workspaceId";

// The sidebar and active breadcrumb own custom rows with the tile and
// their inline rename, colour and context-menu controls.
const SANCTIONED_FILES = [
  "apps/web/src/components/matter-ref.tsx",
  "apps/web/src/components/app-sidebar.tsx",
  "apps/web/src/components/breadcrumbs/workspace-breadcrumb.tsx",
];

// This listing already renders its own tile and metadata in the link.
// A context-menu wrapper alone cannot make arbitrary link content a matter label.
const CUSTOM_LISTINGS = [
  "apps/web/src/routes/_protected.chat/-components/chat-index.page.tsx",
];
const LISTING_WRAPPER = "MatterContextMenu";
// The picker's row is the matter's tile and name; beside it sits the same
// matter's link for the pointer (new tab, middle-click, copy), hidden from
// assistive tech and the tab order, where the row's own shortcut opens it.
const CHAT_MATTER_PICKER =
  "apps/web/src/components/chat/chat-matter-picker.tsx";

// `<Navigate>` is a redirect, not a clickable affordance.
const REDIRECT_ELEMENTS = new Set(["Navigate"]);

const getStringAttrValue = (value: unknown): string | null =>
  staticStringValue(
    isAstNode(value) && value.type === "JSXExpressionContainer"
      ? value.expression
      : value,
  );

/** An attribute's static value: `true` for a bare flag, the literal (a
 *  negative number included) otherwise; undefined when absent or dynamic. */
const literalAttribute = (opening: unknown, name: string): unknown => {
  const attr =
    isAstNode(opening) && Array.isArray(opening.attributes)
      ? opening.attributes.find(
          (candidate: unknown) =>
            isAstNode(candidate) &&
            candidate.type === "JSXAttribute" &&
            jsxName(candidate.name) === name,
        )
      : undefined;
  if (!isAstNode(attr)) {
    return undefined;
  }
  if (attr.value === null) {
    return true;
  }
  const expression =
    isAstNode(attr.value) && attr.value.type === "JSXExpressionContainer"
      ? attr.value.expression
      : attr.value;
  if (!isAstNode(expression)) {
    return undefined;
  }
  if (expression.type === "Literal") {
    return expression.value;
  }
  return expression.type === "UnaryExpression" &&
    expression.operator === "-" &&
    isAstNode(expression.argument) &&
    typeof expression.argument.value === "number"
    ? -expression.argument.value
    : undefined;
};

/** A new-tab link out of the tab order and hidden from assistive tech: the
 *  pointer's twin of a row that already names the matter. */
const isPointerOnlyNewTabLink = (opening: unknown): boolean => {
  const ariaHidden = literalAttribute(opening, "aria-hidden");
  return (
    literalAttribute(opening, "target") === "_blank" &&
    literalAttribute(opening, "tabIndex") === -1 &&
    (ariaHidden === true || ariaHidden === "true")
  );
};

const hasListingWrapperAncestor = (node: unknown): boolean => {
  let current = isAstNode(node) ? node.parent : null;
  while (isAstNode(current)) {
    if (current.type === "JSXElement") {
      const openingElement = current.openingElement;
      if (
        isAstNode(openingElement) &&
        jsxName(openingElement.name) === LISTING_WRAPPER
      ) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
};

export default eslintCompatPlugin({
  meta: { name: "require-matter-affordance" },
  rules: {
    "require-matter-affordance": {
      meta: {
        type: "problem",
        messages: {
          rawMatterLink:
            `Use <MatterRef matter={...} /> in place of <{{tag}} to="${MATTER_ROUTE}"> ` +
            "to render the matter's tile and name. Wrap browsable listings " +
            "in <MatterContextMenu> or wire them with useMatterContextMenu.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return !isFileIn(context, SANCTIONED_FILES);
          },
          JSXAttribute(node) {
            if (jsxName(node.name) !== "to") {
              return;
            }
            if (getStringAttrValue(node.value) !== MATTER_ROUTE) {
              return;
            }

            const opening = node.parent;
            if (!isAstNode(opening) || opening.type !== "JSXOpeningElement") {
              return;
            }
            const tag = jsxName(opening.name);
            if (tag === null || REDIRECT_ELEMENTS.has(tag)) {
              return;
            }
            if (
              isFileIn(context, CUSTOM_LISTINGS) &&
              hasListingWrapperAncestor(opening)
            ) {
              return;
            }
            if (
              isFileIn(context, [CHAT_MATTER_PICKER]) &&
              isPointerOnlyNewTabLink(opening)
            ) {
              return;
            }

            context.report({
              node,
              messageId: "rawMatterLink",
              data: { tag },
            });
          },
        };
      },
    },
  },
});
