// No text is set in capitals through CSS (DESIGN.md, Text Sizes).
//
// Small capitals over a group ("ACCOUNT", "FIRM SETUP") are harder to read
// than the words themselves, and languages capitalise differently: German "ß"
// becomes "SS", Turkish "i" becomes "I" unless the element names its language,
// and scripts without case show no heading at all. A heading's place comes
// from its size and the space around it.
//
// A code that is written in capitals (a language tag, a file extension, an
// initial) is written that way in its value, so what is copied, searched and
// read aloud is what is shown.
//
// Flagged:
//   <p className="text-xs tracking-wide uppercase">        fixed: "text-xs"
//   cn("text-xs sm:uppercase", className)
//   const LABEL_CLASS = "text-xs uppercase"
//   <p style={{ textTransform: "uppercase" }}>
//   `.label { text-transform: uppercase; }`                CSS held in a string
// Allowed:
//   {language.toUpperCase()}
//   "Use uppercase AND, OR, NOT"                           prose
//   mode === "uppercase"                                   a value
//
// Analysis boundary: this reads string literals and template chunks. A class
// assembled at run time is not seen. Stylesheets are covered by stylelint, and
// `.astro` files by apps/landing/scripts/check-template-classes.ts.

import type { ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  hasCapitalsClass,
  hasCapitalsDeclaration,
  looksLikeClasses,
  withoutCapitals,
} from "./css-capitals.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  jsxName,
  memberPropertyName,
} from "./utils.ts";

const RULE_NAME = "no-css-capitals";

const CLASS_COMPOSERS: ReadonlySet<string> = new Set([
  "cn",
  "cva",
  "clsx",
  "cx",
  "twMerge",
]);
const CLASS_PROP = /^class$|class(?:Name|Names|es)$/iu;
const CLASS_CONSTANT = /class(?:_?names?|es)?$/iu;

// Nodes a class string passes through on its way to a class prop, a composer
// or a constant. A comparison is not one, so its operands stay values.
const CARRIERS: ReadonlySet<string> = new Set([
  "ArrayExpression",
  "ConditionalExpression",
  "JSXExpressionContainer",
  "LogicalExpression",
  "ObjectExpression",
  "ParenthesizedExpression",
  "TemplateLiteral",
  "TSAsExpression",
  "TSSatisfiesExpression",
]);

type StringUse = "class" | "text-transform" | "unknown";

const stringUse = (node: ESTree.Node): StringUse => {
  let current: unknown = node.parent;
  while (isAstNode(current)) {
    const ancestor = current as ESTree.Node;
    switch (ancestor.type) {
      case "JSXAttribute": {
        return CLASS_PROP.test(jsxName(ancestor.name) ?? "")
          ? "class"
          : "unknown";
      }
      case "CallExpression": {
        return ancestor.callee.type === "Identifier" &&
          CLASS_COMPOSERS.has(ancestor.callee.name)
          ? "class"
          : "unknown";
      }
      case "VariableDeclarator": {
        return ancestor.id.type === "Identifier" &&
          CLASS_CONSTANT.test(ancestor.id.name)
          ? "class"
          : "unknown";
      }
      case "AssignmentExpression": {
        return ancestor.left.type === "MemberExpression" &&
          memberPropertyName(ancestor.left) === "textTransform"
          ? "text-transform"
          : "unknown";
      }
      case "Property": {
        const name = getPropertyName(ancestor.key);
        if (name === "textTransform") {
          return "text-transform";
        }
        if (name !== null && CLASS_PROP.test(name)) {
          return "class";
        }
        break;
      }
      default: {
        if (!CARRIERS.has(ancestor.type)) {
          return "unknown";
        }
      }
    }
    current = ancestor.parent;
  }
  return "unknown";
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        fixable: "code",
        messages: {
          capitals:
            "Do not set text in capitals through CSS. A small heading is " +
            '`Heading` (`@stll/ui/heading`) with `variant="note"`, or the ' +
            "same words without the class. For a code that is written in " +
            "capitals (a language tag, a file extension), call " +
            "`toUpperCase()` where the value is made.",
        },
      },
      createOnce(context) {
        const isEnforced = (node: ESTree.Node) =>
          guardEnforcesLine({
            guard: RULE_NAME,
            file: filenameForContext(context),
            line: context.sourceCode.getLocFromIndex(node.range[0]).line,
          });
        const check = (node: ESTree.Node, value: string) => {
          if (hasCapitalsDeclaration(value)) {
            if (isEnforced(node)) {
              context.report({ node, messageId: "capitals" });
            }
            return;
          }
          // Cheap refusal before the walk: almost no string names it.
          if (!value.includes("uppercase")) {
            return;
          }
          const use = stringUse(node);
          if (use === "text-transform") {
            if (value.trim() === "uppercase" && isEnforced(node)) {
              context.report({ node, messageId: "capitals" });
            }
            return;
          }
          if (
            !hasCapitalsClass(value) ||
            (use === "unknown" && !looksLikeClasses(value)) ||
            !isEnforced(node)
          ) {
            return;
          }
          context.report({
            node,
            messageId: "capitals",
            fix: (fixer) => {
              const source = context.sourceCode.getText(node);
              const replacement = withoutCapitals(value);
              // An escape or a character reference makes the source differ
              // from the value; an emptied class has to go with its attribute
              // or argument. Both are left to a person.
              return source.includes(value) && replacement.trim() !== ""
                ? fixer.replaceText(
                    node,
                    source.replace(value, () => replacement),
                  )
                : null;
            },
          });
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
