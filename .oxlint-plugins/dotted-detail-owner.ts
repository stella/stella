// A dotted underline says "more here" and nothing else, so its owner draws it:
// `DottedDetail` (`@stll/ui/dotted-detail`), or its `DOTTED_DETAIL_RULE_CLASS`
// on a citation whose card is the reference peek. Marks on a document's text
// (`TextMark`) are the one other use, and theirs is the mark's own file.
//
// Flagged:
//   <span className="underline decoration-dotted">
//   cn("hover:decoration-dotted", className)
//   <span style={{ textDecorationStyle: "dotted" }}>
//   `.term { text-decoration: underline dotted; }`     CSS held in a string
// Allowed:
//   <TextMark variant="dotted">                        a mark on text
//   "border-b border-dotted"                           a line, not an underline
//
// Analysis boundary: this reads string literals and template chunks. A class
// assembled at run time is not seen. There is no autofix: a link takes a solid
// underline and a detail takes the component, which the class cannot tell.

import type { ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  classBaseName,
  classTokens,
  filenameForContext,
  getPropertyName,
} from "./utils.ts";

const RULE_NAME = "dotted-detail-owner";

const DOTTED_UTILITY =
  /^!?(?:decoration-dotted|\[text-decoration(?:-style)?:[^\]]*\bdotted\b[^\]]*\])!?$/u;
const DOTTED_DECLARATION = /text-decoration(?:-style)?\s*:[^;{}]*\bdotted\b/iu;
const DECORATION_PROPERTIES: ReadonlySet<string> = new Set([
  "textDecoration",
  "textDecorationStyle",
]);

const isDottedClass = (token: string): boolean =>
  DOTTED_UTILITY.test(classBaseName(token)) ||
  DOTTED_UTILITY.test(token.slice(token.lastIndexOf(":[") + 1));

const isDecorationValue = (node: ESTree.Node): boolean => {
  const { parent } = node;
  return (
    parent?.type === "Property" &&
    DECORATION_PROPERTIES.has(getPropertyName(parent.key) ?? "")
  );
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          dotted:
            'A dotted underline means "more here". Words that open a card are ' +
            "`DottedDetail` (`@stll/ui/dotted-detail`); a citation whose card " +
            "is the reference peek takes its `DOTTED_DETAIL_RULE_CLASS`; a " +
            "mark on a document's text is `TextMark`. A link or a button that " +
            "leads somewhere takes a solid underline.",
        },
      },
      createOnce(context) {
        const check = (node: ESTree.Node, value: string) => {
          // Cheap refusal first: almost no string names it.
          if (!value.includes("dotted")) {
            return;
          }
          if (
            !classTokens(value).some(isDottedClass) &&
            !DOTTED_DECLARATION.test(value) &&
            !(/\bdotted\b/u.test(value) && isDecorationValue(node))
          ) {
            return;
          }
          if (
            guardEnforcesLine({
              guard: RULE_NAME,
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(node.range[0]).line,
            })
          ) {
            context.report({ node, messageId: "dotted" });
          }
        };

        return {
          Literal(node) {
            if (typeof node.value === "string") {
              check(node, node.value);
            }
          },
          TemplateElement(node) {
            check(node, node.value.raw);
          },
        };
      },
    },
  },
} satisfies Plugin;
