// Word stores its non-breaking hyphen as 0x1E and its optional hyphen as 0x1F,
// and every case-law reader reads them one way: U+2011 and nothing.
// `@stll/legal-ast/word-hyphens` owns both the codes and what they read as,
// and the ingestion boundary applies it to every decision, so a reader that
// spells either again drifts from the others (one more `"\u2011"`, one more
// `.replaceAll("\u001e", ...)`).
//
// Flagged, in the case-law reader and ingestion sources the config scopes:
//   "\u001e", "x\x1fy", `\u{1e}`         (a string or template holding a code)
//   /[\u001e\u001f]/u                     (a regular expression matching one)
//   new RegExp("\\u001e", "gu")           (a pattern string spelling one)
//   String.fromCodePoint(0x1e)            (also fromCharCode, 30, 31, 0x2011)
//   /\u2011/u                             (a pattern of the hyphen alone)
//   "\u2011", "‑"                    (the non-breaking hyphen alone)
// Accepted:
//   import { WORD_NON_BREAKING_HYPHEN } from "@stll/legal-ast/word-hyphens"
//   normalizeWordHyphens(text)
//   "[-‐‑‒–—]"                            (the hyphen among other dashes)
//   0x1f === bytes[0]                     (a number, not a character)
//
// Boundary: syntactic. A code built at run time from a computed number, or
// a non-breaking hyphen inside a longer string, is outside it. The owner and
// modules that name the C0 range or use the codes as separators (block-anchor
// hashing, the dangerous-character class) are out of scope in
// `oxlint.config.ts`, as are tests and fixtures.

import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  type AstNode,
  filenameForContext,
  isAstNode,
  isTestFile,
  isUnshadowedGlobalIdentifier,
  memberPropertyName,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-local-word-hyphens";
const NON_BREAKING_HYPHEN_CODE = String.fromCodePoint(0x1e);
const OPTIONAL_HYPHEN_CODE = String.fromCodePoint(0x1f);
const NON_BREAKING_HYPHEN = "\u2011";
/**
 * A pattern escape spelling 0x1E or 0x1F (`\x1e`, `\u001f`, `\u{1e}`), after
 * an even run of backslashes, so an escaped backslash (`\\x1e`) is text.
 */
const PATTERN_ESCAPE =
  /(?:^|[^\\])(?:\\\\)*\\(?:x1[ef]|u001[ef]|u\{0*1[ef]\})/iu;
/** A pattern of the non-breaking hyphen alone, escaped or not. */
const NON_BREAKING_HYPHEN_PATTERN = /^(?:\u2011|\\u2011|\\u\{2011\})$/iu;
const CODE_POINT_FACTORIES = new Set(["fromCodePoint", "fromCharCode"]);
const WORD_HYPHEN_CODES = new Set([0x1e, 0x1f, 0x20_11]);

const MESSAGE =
  "Word's hyphen codes (0x1E, 0x1F) and the non-breaking hyphen they read as are spelled once, in @stll/legal-ast/word-hyphens. Import `WORD_NON_BREAKING_HYPHEN` or `WORD_OPTIONAL_HYPHEN` for what a reader emits, or apply `normalizeWordHyphens` to text that may hold the codes.";

const holdsWordHyphenCode = (value: string): boolean =>
  value.includes(NON_BREAKING_HYPHEN_CODE) ||
  value.includes(OPTIONAL_HYPHEN_CODE);

const isWordHyphenText = (value: string): boolean =>
  holdsWordHyphenCode(value) || value === NON_BREAKING_HYPHEN;

/** A template tagged `String.raw`, whose value is its raw text. */
const isStringRawTemplate = (node: AstNode): boolean => {
  const parent = isAstNode(node.parent) ? node.parent : null;
  const tag = parent?.type === "TaggedTemplateExpression" ? parent.tag : null;
  return (
    isAstNode(tag) &&
    tag.type === "MemberExpression" &&
    memberPropertyName(tag) === "raw" &&
    isAstNode(tag.object) &&
    tag.object.type === "Identifier" &&
    tag.object.name === "String"
  );
};

const isWordHyphenPattern = (pattern: string): boolean =>
  holdsWordHyphenCode(pattern) ||
  PATTERN_ESCAPE.test(pattern) ||
  NON_BREAKING_HYPHEN_PATTERN.test(pattern);

/** The pattern argument of `new RegExp(...)` or `RegExp(...)`. */
const isRegExpPatternArgument = (node: unknown): boolean => {
  if (!isAstNode(node) || !isAstNode(node.parent)) {
    return false;
  }
  const { parent } = node;
  return (
    (parent.type === "NewExpression" || parent.type === "CallExpression") &&
    Array.isArray(parent.arguments) &&
    parent.arguments.at(0) === node &&
    isAstNode(parent.callee) &&
    parent.callee.type === "Identifier" &&
    parent.callee.name === "RegExp"
  );
};

const regexPattern = (node: unknown): string | null => {
  if (
    !isAstNode(node) ||
    typeof node.regex !== "object" ||
    node.regex === null ||
    !("pattern" in node.regex)
  ) {
    return null;
  }
  const { pattern } = node.regex;
  return typeof pattern === "string" ? pattern : null;
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        docs: {
          description:
            "Read Word's hyphen codes only through @stll/legal-ast/word-hyphens.",
        },
        messages: { localWordHyphen: MESSAGE },
        schema: [],
      },
      createOnce(context) {
        return {
          before: () => !isTestFile(filenameForContext(context)),
          Literal(node) {
            const pattern = regexPattern(node);
            if (pattern !== null) {
              if (isWordHyphenPattern(pattern)) {
                context.report({ node, messageId: "localWordHyphen" });
              }
              return;
            }
            if (
              typeof node.value === "string" &&
              (isWordHyphenText(node.value) ||
                (isRegExpPatternArgument(node) &&
                  isWordHyphenPattern(node.value)))
            ) {
              context.report({ node, messageId: "localWordHyphen" });
            }
          },
          TemplateLiteral(node) {
            const raw = isAstNode(node) && isStringRawTemplate(node);
            const quasis = node.quasis.map((quasi) =>
              raw ? quasi.value.raw : (quasi.value.cooked ?? quasi.value.raw),
            );
            if (
              quasis.some(holdsWordHyphenCode) ||
              (node.expressions.length === 0 &&
                quasis.join("") === NON_BREAKING_HYPHEN)
            ) {
              context.report({ node, messageId: "localWordHyphen" });
            }
          },
          CallExpression(node) {
            const callee = unwrapExpression(node.callee);
            if (
              !isAstNode(callee) ||
              callee.type !== "MemberExpression" ||
              !CODE_POINT_FACTORIES.has(memberPropertyName(callee) ?? "") ||
              !isAstNode(callee.object) ||
              callee.object.type !== "Identifier" ||
              callee.object.name !== "String" ||
              !isUnshadowedGlobalIdentifier(context, callee.object)
            ) {
              return;
            }
            const spellsCode = node.arguments.some((argument) => {
              const value = unwrapExpression(argument);
              return (
                isAstNode(value) &&
                value.type === "Literal" &&
                typeof value.value === "number" &&
                WORD_HYPHEN_CODES.has(value.value)
              );
            });
            if (spellsCode) {
              context.report({ node, messageId: "localWordHyphen" });
            }
          },
        };
      },
    },
  },
});
