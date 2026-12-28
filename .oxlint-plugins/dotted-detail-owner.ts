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
// assembled at run time is not seen, nor is a style set from script
// (`element.style.textDecorationStyle = "dotted"`). Stylesheets are Stylelint's
// (`.stylelintrc.json`). There is no autofix: a link takes a solid
// underline and a detail takes the component, which the class cannot tell.

import type { ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { filenameForContext, getPropertyName } from "./utils.ts";

const RULE_NAME = "dotted-detail-owner";

/** One spelling for all: lower case, with Tailwind's `!` and the `_` it reads
 *  as a space both written as spaces. */
const normalised = (value: string): string =>
  value.toLowerCase().replaceAll(/[!_]/gu, " ");

// The utility under any variant, or the declaration behind it, in brackets or
// in CSS text.
const DOTTED_UNDERLINE =
  /(?:^|[\s:])decoration-dotted(?:\s|$)|text-decoration(?:-style)?\s*:[^;{}\]]*\bdotted\b/u;

const DECORATION_PROPERTIES: ReadonlySet<string> = new Set([
  "textDecoration",
  "textDecorationStyle",
]);

// Nodes a style value passes through on its way to its property. A comparison
// is not one, so its operands stay values.
const CARRIERS: ReadonlySet<string> = new Set([
  "ConditionalExpression",
  "LogicalExpression",
  "ParenthesizedExpression",
  "TemplateLiteral",
  "TSAsExpression",
  "TSSatisfiesExpression",
]);

const isDecorationValue = (node: ESTree.Node): boolean => {
  let ancestor = node.parent;
  while (ancestor !== null && CARRIERS.has(ancestor.type)) {
    ancestor = ancestor.parent;
  }
  return (
    ancestor?.type === "Property" &&
    DECORATION_PROPERTIES.has(getPropertyName(ancestor.key) ?? "")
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
            "`DottedDetail` (`@stll/ui/dotted-detail`): the fact a reader " +
            'decides by stays in the words ("written by AI"), only its ' +
            "detail waits in the card; a citation whose card " +
            "is the reference peek takes its `DOTTED_DETAIL_RULE_CLASS`; a " +
            "mark on a document's text is `TextMark`. A link or a button that " +
            "leads somewhere takes a solid underline.",
        },
      },
      createOnce(context) {
        const check = (node: ESTree.Node, value: string) => {
          const text = normalised(value);
          if (
            !DOTTED_UNDERLINE.test(text) &&
            !(/\bdotted\b/u.test(text) && isDecorationValue(node))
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
