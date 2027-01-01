// A table column's `cell` and `header` are functions that return an element,
// never a component by its name.
//
// `drawColumnPart` calls them, so that new data does not start over whatever
// they draw. A component given by name would run its hooks inside the row that
// draws it, and break as soon as the columns change their order or number.
//
// Read by name, in any object literal: a component bound to a lower-case name
// passes, and `rules-of-hooks` reports hooks in a function written in place.
//
//   Flagged:  { cell: ReviewCell }      { header: memo(Title) }
//   Fine:     { cell: () => <ReviewCell /> }      { cell: renderAuthorCell }

import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-component-as-column-part";
const COLUMN_PARTS = new Set(["cell", "header", "footer"]);
const COMPONENT_WRAPPERS = new Set(["memo", "lazy", "forwardRef"]);
// PascalCase; a constant such as HEADER_HEIGHT is no component.
const COMPONENT_NAME = /^[A-Z](?:[A-Za-z0-9]*[a-z][A-Za-z0-9]*)?$/u;

const nameOf = (node: unknown): string | null => {
  const value = unwrapExpression(node);
  if (value?.type === "MemberExpression") {
    return getPropertyName(value.property);
  }
  return isIdentifier(value) ? value.name : null;
};

const isComponent = (node: unknown): boolean => {
  const value = unwrapExpression(node);
  if (value?.type === "CallExpression") {
    return COMPONENT_WRAPPERS.has(nameOf(value.callee) ?? "");
  }
  return COMPONENT_NAME.test(nameOf(value) ?? "");
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          component:
            "A column's `{{part}}` is called, not mounted: write `() => <Component />` instead of the component's name.",
        },
      },
      createOnce(context) {
        return {
          Property(node) {
            if (
              !isAstNode(node.parent) ||
              node.parent.type !== "ObjectExpression"
            ) {
              return;
            }
            const part = getPropertyName(node.key);
            if (
              part !== null &&
              COLUMN_PARTS.has(part) &&
              isComponent(node.value) &&
              guardEnforcesLine({
                guard: RULE_NAME,
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(node.value.range[0])
                  .line,
              })
            ) {
              context.report({
                node: node.value,
                messageId: "component",
                data: { part },
              });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
