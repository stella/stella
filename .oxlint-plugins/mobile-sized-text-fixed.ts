// Text sized to fit a shape does not grow with the reader's text size.
//
// Initials in a circle take their size from the circle. The system enlarges
// text and not the circle, so at a large text size the letters are cut off.
//
// Flagged:
//   <Text style={{ fontSize: size * 0.42 }}>PH</Text>;
//
// Accepted:
//   <Text allowFontScaling={false} style={{ fontSize: size * 0.42 }}>PH</Text>;
//   <Text style={{ fontSize: 14 }}>Words</Text>;   (nothing to fit)
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  jsxName,
} from "./utils.ts";

const isComputedSize = (property: unknown): boolean =>
  isAstNode(property) &&
  property.type === "Property" &&
  getPropertyName(property.key) === "fontSize" &&
  isAstNode(property.value) &&
  property.value.type !== "Literal";

const RULE_NAME = "mobile-sized-text-fixed";

// First week: only lines this change touched
// (scripts/guard-rollouts/mobile-sized-text-fixed.json).
const enforced = (context: Context, { range }: { range: [number, number] }) =>
  guardEnforcesLine({
    guard: RULE_NAME,
    file: filenameForContext(context),
    line: context.sourceCode.getLocFromIndex(range[0]).line,
  });

export default {
  meta: { name: "mobile-sized-text-fixed" },
  rules: {
    "mobile-sized-text-fixed": {
      meta: {
        type: "problem",
        docs: { description: "Text sized to fit a shape does not scale" },
        messages: {
          scales:
            "This text takes its size from what it sits in, which does not grow with the reader's text size. Add allowFontScaling={false}, or let both grow.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          JSXOpeningElement(node) {
            if (jsxName(node.name) !== "Text") {
              return;
            }
            const attribute = (name: string) =>
              node.attributes.find(
                (candidate) =>
                  candidate.type === "JSXAttribute" &&
                  jsxName(candidate.name) === name,
              );
            const style = attribute("style");
            if (
              style?.type !== "JSXAttribute" ||
              style.value?.type !== "JSXExpressionContainer" ||
              style.value.expression.type !== "ObjectExpression" ||
              attribute("allowFontScaling") !== undefined
            ) {
              return;
            }
            if (
              style.value.expression.properties.some(isComputedSize) &&
              enforced(context, node)
            ) {
              context.report({ messageId: "scales", node });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
