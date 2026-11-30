// A button sizes to its label unless its author asks for full width.
//
// A flex column stretches its children across the cross axis
// (`align-items: stretch`) and a grid stretches them across their cell
// (`justify-items: stretch`), so a `Button` or `ButtonFace` dropped into one
// spans the whole card edge to edge. Flag a shared button whose direct JSX
// parent is a host element whose static class list makes it such a container
// at the base breakpoint:
//
//   <div className="flex flex-col gap-3"><Button>Export</Button></div>
//   <div className={cn("grid gap-2", className)}><Button>Save</Button></div>
//
// and accept the forms that state the size:
//
//   <div className="flex flex-col items-start"><Button>Export</Button></div>
//   <div className="flex flex-col"><Button className="w-full">Export</Button></div>
//   <div className="grid"><Button size="row">Open</Button></div>
//
// Parent alignment counts when written unprefixed; a responsive `md:items-start`
// leaves the base breakpoint stretched. Any string in a conditional class
// argument counts as stated, so a dynamic alignment is never reported. Class
// constants, spread props and non-host parents (components) are out of reach.
//
// The fix adds `self-start` (flex column) or `justify-self-start` (grid) to a
// plain string `className`, or adds the attribute when the button has none.

import { eslintCompatPlugin } from "@oxlint/plugins";

import type { AstNode } from "./utils.ts";
import {
  canonicalModuleId,
  classTokens,
  classVariants,
  filenameForContext,
  getImportedName,
  getImportLocalName,
  isAstNode,
  isIdentifier,
  jsxName,
  repoRelativeFilename,
  staticStringValue,
} from "./utils.ts";

// The shared button components, by canonical module id.
const BUTTON_EXPORTS: ReadonlyMap<string, string> = new Map([
  ["@stll/ui/button", "Button"],
  ["packages/ui/src/components/button", "Button"],
  ["@stll/ui/control-face", "ButtonFace"],
  ["packages/ui/src/components/control-face", "ButtonFace"],
]);

// Sizes whose box is a full-width row or a run of text by design
// (`BUTTON_SIZE_CLASS_NAMES` in packages/ui/src/components/button-classes.ts),
// and the icon squares, which set their own width.
const FULL_ROW_SIZES: ReadonlySet<string> = new Set([
  "inline",
  "inspector-row",
  "row",
]);
const ICON_SIZE_PREFIX = "icon";

// `layout="wrap"` is the full-width row layout for a long label.
const ROW_LAYOUT = "wrap";

// `variant="plain"` draws no box: its content is its look, and its
// `className` places it (`plain-button-placement-only`).
const BOXLESS_VARIANT = "plain";

const CONTAINER_KIND = {
  flexColumn: "flexColumn",
  grid: "grid",
} as const;

type ContainerKind = (typeof CONTAINER_KIND)[keyof typeof CONTAINER_KIND];

const SELF_ALIGNMENT_FIX = {
  flexColumn: "self-start",
  grid: "justify-self-start",
} as const satisfies Record<ContainerKind, string>;

const PARENT_ALIGNMENT = {
  flexColumn: /^(?:items|place-items)-/u,
  grid: /^(?:justify-items|place-items)-/u,
} as const satisfies Record<ContainerKind, RegExp>;

// Widths the button states for itself. `w-auto` is the stretched default,
// not a stated width.
const BUTTON_WIDTH_STATEMENT = /^(?:w-(?!auto$)|size-|flex-1$|grow)/u;

// Self-alignment counts only on the axis the container stretches: `self-*`
// overrides a flex column's `align-items`, `justify-self-*` a grid's
// `justify-items`; each is inert in the other container.
const BUTTON_SELF_ALIGNMENT = {
  flexColumn: /^(?:self|place-self)-/u,
  grid: /^(?:justify-self|place-self)-/u,
} as const satisfies Record<ContainerKind, RegExp>;

// The utility a token applies at the base breakpoint, or null when a variant
// (`md:`, `hover:`) scopes it. `!` marks importance, not a different utility.
const baseUtility = (token: string): string | null =>
  classVariants(token) === "" ? token.replaceAll("!", "") : null;

const getAttribute = (openingElement: AstNode, name: string): AstNode | null =>
  (Array.isArray(openingElement.attributes)
    ? openingElement.attributes
    : []
  ).find(
    (attribute): attribute is AstNode =>
      isAstNode(attribute) &&
      attribute.type === "JSXAttribute" &&
      jsxName(attribute.name) === name,
  ) ?? null;

const attributeExpression = (attribute: AstNode): unknown => {
  const { value } = attribute;
  return isAstNode(value) && value.type === "JSXExpressionContainer"
    ? value.expression
    : value;
};

const isClassHelperCall = (node: AstNode): boolean =>
  node.type === "CallExpression" &&
  (isIdentifier(node.callee, "cn") || isIdentifier(node.callee, "clsx")) &&
  Array.isArray(node.arguments);

// The tokens a className applies on every render: a static string, or the
// static string arguments of `cn`/`clsx`. Null when the list is unknown.
const unconditionalTokens = (className: unknown): string[] | null => {
  const value = staticStringValue(className);
  if (value !== null) {
    return classTokens(value);
  }
  if (!isAstNode(className) || !isClassHelperCall(className)) {
    return null;
  }
  const args: unknown[] = Array.isArray(className.arguments)
    ? className.arguments
    : [];
  return args.flatMap((argument) => {
    const argumentValue = staticStringValue(argument);
    return argumentValue === null ? [] : classTokens(argumentValue);
  });
};

// Every class token the expression could apply: string literals and template
// chunks anywhere inside it, conditional branches included.
const possibleTokens = (node: unknown): string[] => {
  if (!isAstNode(node)) {
    return [];
  }
  if (node.type === "Literal") {
    return typeof node.value === "string" ? classTokens(node.value) : [];
  }
  if (node.type === "TemplateElement") {
    const { value } = node;
    return typeof value === "object" &&
      value !== null &&
      "cooked" in value &&
      typeof value.cooked === "string"
      ? classTokens(value.cooked)
      : [];
  }
  return Object.entries(node).flatMap(([key, child]) => {
    if (key === "parent") {
      return [];
    }
    return Array.isArray(child)
      ? child.flatMap(possibleTokens)
      : possibleTokens(child);
  });
};

const containerKind = (tokens: readonly string[]): ContainerKind | null => {
  const base = new Set(tokens.map(baseUtility));
  if (base.has("grid") || base.has("inline-grid")) {
    return CONTAINER_KIND.grid;
  }
  if (
    (base.has("flex") || base.has("inline-flex")) &&
    (base.has("flex-col") || base.has("flex-col-reverse"))
  ) {
    return CONTAINER_KIND.flexColumn;
  }
  return null;
};

// The host element that lays the button out: the nearest JSX element above
// it, seen through expression containers, conditionals and fragments.
const layoutParent = (element: AstNode): AstNode | null => {
  let current: unknown = element.parent;
  while (isAstNode(current)) {
    switch (current.type) {
      case "JSXElement": {
        const opening = current.openingElement;
        if (!isAstNode(opening) || !isAstNode(opening.name)) {
          return null;
        }
        const name = opening.name;
        return name.type === "JSXIdentifier" &&
          typeof name.name === "string" &&
          /^[a-z]/u.test(name.name)
          ? opening
          : null;
      }
      case "JSXExpressionContainer":
      case "JSXFragment":
      case "ConditionalExpression":
      case "LogicalExpression":
      case "ParenthesizedExpression":
        current = current.parent;
        break;
      default:
        return null;
    }
  }
  return null;
};

const statesOwnSize = (
  openingElement: AstNode,
  kind: ContainerKind,
): boolean => {
  const size = getAttribute(openingElement, "size");
  const sizeValue =
    size === null ? null : staticStringValue(attributeExpression(size));
  if (
    sizeValue !== null &&
    (FULL_ROW_SIZES.has(sizeValue) || sizeValue.startsWith(ICON_SIZE_PREFIX))
  ) {
    return true;
  }
  const variant = getAttribute(openingElement, "variant");
  if (
    variant !== null &&
    staticStringValue(attributeExpression(variant)) === BOXLESS_VARIANT
  ) {
    return true;
  }
  const layout = getAttribute(openingElement, "layout");
  if (
    layout !== null &&
    staticStringValue(attributeExpression(layout)) === ROW_LAYOUT
  ) {
    return true;
  }
  const className = getAttribute(openingElement, "className");
  return (
    className !== null &&
    possibleTokens(attributeExpression(className)).some((token) => {
      const utility = baseUtility(token);
      return (
        utility !== null &&
        (BUTTON_WIDTH_STATEMENT.test(utility) ||
          BUTTON_SELF_ALIGNMENT[kind].test(utility))
      );
    })
  );
};

// A spread after `className`, or any spread when the fix would add the
// attribute, may supply the class list that renders, so an edit to the
// written one proves nothing.
const spreadCanOverrideClassName = (
  openingElement: AstNode,
  className: AstNode | null,
): boolean => {
  const attributes: unknown[] = Array.isArray(openingElement.attributes)
    ? openingElement.attributes
    : [];
  const start = className === null ? -1 : attributes.indexOf(className);
  return attributes
    .slice(start + 1)
    .some(
      (attribute) =>
        isAstNode(attribute) && attribute.type === "JSXSpreadAttribute",
    );
};

export default eslintCompatPlugin({
  meta: { name: "no-stretched-button" },
  rules: {
    "no-stretched-button": {
      meta: {
        type: "problem",
        fixable: "code",
        messages: {
          flexColumn:
            "This button stretches to its flex column's full width. Size it to its label (`items-start` on the parent or `self-start` on the button), or state `w-full` explicitly.",
          grid: "This button stretches to its grid cell's full width. Size it to its label (`justify-items-start` on the grid or `justify-self-start` on the button), or state `w-full` explicitly.",
        },
      },
      createOnce(context) {
        const buttons = new Set<string>();
        return {
          before() {
            buttons.clear();
            return filenameForContext(context).endsWith(".tsx");
          },
          ImportDeclaration(node) {
            const source = staticStringValue(node.source);
            if (source === null) {
              return;
            }
            const exported = BUTTON_EXPORTS.get(
              canonicalModuleId(source, repoRelativeFilename(context)),
            );
            if (exported === undefined) {
              return;
            }
            for (const specifier of node.specifiers) {
              const local = getImportLocalName(specifier);
              if (getImportedName(specifier) === exported && local !== null) {
                buttons.add(local);
              }
            }
          },
          JSXOpeningElement(node) {
            if (
              !isAstNode(node) ||
              !isAstNode(node.name) ||
              node.name.type !== "JSXIdentifier" ||
              typeof node.name.name !== "string" ||
              !buttons.has(node.name.name) ||
              !isAstNode(node.parent)
            ) {
              return;
            }
            const parent = layoutParent(node.parent);
            const parentClass =
              parent === null ? null : getAttribute(parent, "className");
            if (parentClass === null) {
              return;
            }
            const parentExpression = attributeExpression(parentClass);
            const tokens = unconditionalTokens(parentExpression);
            const kind = tokens === null ? null : containerKind(tokens);
            if (
              kind === null ||
              possibleTokens(parentExpression).some((token) => {
                const utility = baseUtility(token);
                return utility !== null && PARENT_ALIGNMENT[kind].test(utility);
              }) ||
              statesOwnSize(node, kind)
            ) {
              return;
            }
            const alignment = SELF_ALIGNMENT_FIX[kind];
            context.report({
              node,
              messageId: kind,
              fix: (fixer) => {
                const className = getAttribute(node, "className");
                if (spreadCanOverrideClassName(node, className)) {
                  return null;
                }
                if (className === null) {
                  return fixer.insertTextAfter(
                    node.name,
                    ` className="${alignment}"`,
                  );
                }
                const value = className.value;
                if (
                  !isAstNode(value) ||
                  value.type !== "Literal" ||
                  typeof value.value !== "string"
                ) {
                  return null;
                }
                const raw = context.sourceCode.getText(value);
                const quote = raw.at(0);
                if (
                  (quote !== '"' && quote !== "'") ||
                  raw.includes("\\") ||
                  raw.includes("&")
                ) {
                  return null;
                }
                const existing = classTokens(value.value);
                return fixer.replaceText(
                  value,
                  `${quote}${[...existing, alignment].join(" ")}${quote}`,
                );
              },
            });
          },
        };
      },
    },
  },
});
