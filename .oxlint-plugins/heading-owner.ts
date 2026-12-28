// A heading's look has one owner: `Heading` (`@stll/ui/heading`), whose
// `variant` sets size, weight and spacing. A size or weight written on a raw
// heading starts another scale.
//
// Flagged:
//   <h1 className="text-xl font-semibold">
//   <h2 className={cn("text-sm font-medium", className)}>
// Allowed:
//   <h1 className="sr-only">       a heading that is not drawn
//   <h2 dir="auto">                a heading its container styles
//
// Analysis boundary: this reads the class strings written on the element; a
// class that arrives through an identifier is not seen.

import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  classBaseName,
  classTokens,
  filenameForContext,
  jsxName,
} from "./utils.ts";

const RULE_NAME = "heading-owner";

const HEADING_NAMES = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const TYPE_UTILITY =
  /^(?:text-(?:3xs|2xs|xs|sm|base|lg|\d?xl|\[[\d.]+(?:px|rem|em)\])(?:\/\S+)?|font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)|uppercase)$/u;
const CLASS_STRING = /["'`](?<classes>[^"'`]*)["'`]/gu;

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          styledHeading:
            "Do not set a heading's size or weight by hand. Use Heading from @stll/ui/heading: `variant` says what the heading does, `level` sets its place in the outline.",
        },
      },
      createOnce(context) {
        return {
          JSXOpeningElement(node) {
            if (!HEADING_NAMES.has(jsxName(node.name) ?? "")) {
              return;
            }
            const styled = node.attributes.some(
              (attribute) =>
                attribute.type === "JSXAttribute" &&
                jsxName(attribute.name) === "className" &&
                attribute.value !== null &&
                [
                  ...context.sourceCode
                    .getText(attribute.value)
                    .matchAll(CLASS_STRING),
                ].some((match) =>
                  classTokens(match.groups?.classes ?? "").some((token) =>
                    TYPE_UTILITY.test(classBaseName(token)),
                  ),
                ),
            );
            // First-week rollout: only headings on lines this change touched
            // (scripts/guard-rollouts/heading-owner.json).
            if (
              styled &&
              guardEnforcesLine({
                guard: RULE_NAME,
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(node.range[0]).line,
              })
            ) {
              context.report({ node, messageId: "styledHeading" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
